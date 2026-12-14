//! 로컬 파일 저장소. TS `packages/server/storage/fs.ts`(`checkStorageMarker`, `FsStorage`, `newObjectKey`)와 같다.

use std::{
    io::{Error, ErrorKind, Result},
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
};
use uuid::Uuid;

const MARKER: &str = ".ax-storage-marker";

/// 루트가 심볼릭 링크가 아닌 실제 디렉터리이고(realpath가 같다) 그 안에 표식 파일이 있는지 본다.
/// 표식 경로가 파일이 아니면 TS `new Error(...)`처럼 ENOENT가 아닌 오류다(지우기가 삼키지 않는다).
pub(crate) async fn check_marker(root: &Path) -> Result<()> {
    let info = fs::symlink_metadata(root).await?;
    if !info.is_dir() || !same_path(&fs::canonicalize(root).await?, root) {
        return Err(Error::new(ErrorKind::InvalidData, "Storage root invalid"));
    }
    let marker = fs::symlink_metadata(root.join(MARKER)).await?;
    if !marker.is_file() {
        return Err(Error::new(ErrorKind::InvalidData, "Storage marker missing"));
    }
    Ok(())
}

/// Windows의 canonicalize는 `\\?\` 접두사를 붙이므로 떼고 비교한다(Node realpath와 같은 모양).
fn same_path(real: &Path, root: &Path) -> bool {
    if cfg!(windows)
        && let Some(stripped) = real.to_str().and_then(|text| text.strip_prefix(r"\\?\"))
    {
        return Path::new(stripped) == root;
    }
    real == root
}

/// 저장한 객체의 크기와 sha256(소문자 16진수).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    pub size: u64,
    pub sha256: String,
}

/// `YYYY/MM/<uuid>` 키의 객체를 루트 아래 연, 월 디렉터리에 둔다.
#[derive(Debug, Clone)]
pub struct FsStorage {
    root: PathBuf,
}

/// fs.ts:142 `newObjectKey`: 현재 UTC 연과 두 자리 월.
pub fn new_object_key(id: Uuid) -> String {
    let now = OffsetDateTime::now_utc();
    format!("{}/{:02}/{id}", now.year(), u8::from(now.month()))
}

/// fs.ts:10 키 형식 `^\d{4}\/\d{2}\/<uuid>$`(대소문자 무시).
fn valid_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    bytes.len() == 44
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'/'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'/'
        && bytes[8..].iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn invalid(message: &str) -> Error {
    Error::new(ErrorKind::InvalidData, message)
}

/// 실패하거나 취소된 쓰기의 임시 파일을 지운다(TS `finally`의 unlink, 시간 초과 취소 포함).
struct TempFile(Option<PathBuf>);

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl FsStorage {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    /// fs.ts:21 `checkStorageMarker`.
    pub async fn check_marker(&self) -> Result<()> {
        check_marker(&self.root).await
    }

    /// fs.ts:13 `pathForKey`: (연 디렉터리, 월 디렉터리, 객체 경로). 키 형식이 루트 밖 경로를 막는다.
    fn paths(&self, key: &str) -> Result<(PathBuf, PathBuf, PathBuf)> {
        if !valid_key(key) {
            return Err(Error::new(ErrorKind::InvalidInput, "Invalid storage key"));
        }
        let year = self.root.join(&key[..4]);
        let month = year.join(&key[5..7]);
        let path = month.join(&key[8..]);
        Ok((year, month, path))
    }

    /// 연, 월 디렉터리가 심볼릭 링크가 아닌 실제 디렉터리인지 본다.
    async fn check_dirs(dirs: [&Path; 2]) -> Result<()> {
        for dir in dirs {
            let info = fs::symlink_metadata(dir).await?;
            if !info.is_dir() || !same_path(&fs::canonicalize(dir).await?, dir) {
                return Err(invalid("Storage directory invalid"));
            }
        }
        Ok(())
    }

    /// fs.ts:34 `ensureParent`.
    async fn ensure_parent(&self, key: &str) -> Result<PathBuf> {
        self.check_marker().await?;
        let (year, month, path) = self.paths(key)?;
        fs::create_dir_all(&year).await?;
        fs::create_dir_all(&month).await?;
        Self::check_dirs([&year, &month]).await?;
        Ok(path)
    }

    /// fs.ts:54 `existingPath`.
    async fn existing_path(&self, key: &str) -> Result<PathBuf> {
        self.check_marker().await?;
        let (year, month, path) = self.paths(key)?;
        Self::check_dirs([&year, &month]).await?;
        if !fs::symlink_metadata(&path).await?.is_file() {
            return Err(invalid("Storage object invalid"));
        }
        Ok(path)
    }

    /// fs.ts:74 `put`. 같은 디렉터리의 임시 파일(새로 만들기만, 0600)에 쓰며 크기를 세고 해시한다.
    /// 크기가 `size`와 다르면 실패한다. 표식을 다시 확인한 뒤 하드 링크로 게시하므로 같은 키가 이미
    /// 있으면 실패한다. 임시 이름은 언제나 지운다.
    pub async fn put(&self, key: &str, body: impl AsyncRead + Unpin, size: u64) -> Result<Stored> {
        self.put_until(key, body, size, None).await
    }

    /// [`FsStorage::put`]과 같고, `deadline`이 지나면 임시 파일 쓰기를 멈추고 `TimedOut`이다(fs.ts:93-98
    /// `pipeline(..., { signal })`). 크기 검사, 표식 재검사, 하드 링크는 TS처럼 한도 밖이다.
    pub async fn put_until(
        &self,
        key: &str,
        body: impl AsyncRead + Unpin,
        size: u64,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<Stored> {
        let destination = self.ensure_parent(key).await?;
        let mut temp_name = destination.clone().into_os_string();
        temp_name.push(format!(".{}.tmp", Uuid::new_v4()));
        let temp = PathBuf::from(temp_name);
        let mut guard = TempFile(Some(temp.clone()));
        let written = self
            .write_and_link(body, size, &temp, &destination, deadline)
            .await;
        guard.0 = None;
        match fs::remove_file(&temp).await {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
            _ => written,
        }
    }

    async fn write_and_link(
        &self,
        body: impl AsyncRead + Unpin,
        expected: u64,
        temp: &Path,
        destination: &Path,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<Stored> {
        let write = Self::write(body, expected, temp);
        let (size, hash) = match deadline {
            Some(deadline) => tokio::time::timeout_at(deadline, write)
                .await
                .map_err(|_| Error::new(ErrorKind::TimedOut, "The operation was aborted"))??,
            None => write.await?,
        };
        if size != expected {
            return Err(Error::other("Storage size mismatch"));
        }
        self.check_marker().await?;
        fs::hard_link(temp, destination).await?;
        Ok(Stored {
            size,
            sha256: format!("{:x}", hash.finalize()),
        })
    }

    /// 임시 파일(0600, 새로 만들기)에 본문을 쓰며 크기와 sha256을 센다.
    async fn write(
        mut body: impl AsyncRead + Unpin,
        expected: u64,
        temp: &Path,
    ) -> Result<(u64, Sha256)> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(temp).await?;
        let mut hash = Sha256::new();
        let mut size: u64 = 0;
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let read = body.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            size += read as u64;
            if size > expected {
                return Err(Error::other("Storage size exceeded"));
            }
            hash.update(&buffer[..read]);
            file.write_all(&buffer[..read]).await?;
        }
        file.flush().await?;
        Ok((size, hash))
    }

    /// fs.ts:111 `get`: 확인한 객체 파일을 읽기로 연다.
    pub async fn get(&self, key: &str) -> Result<fs::File> {
        fs::File::open(self.existing_path(key).await?).await
    }

    /// fs.ts:120 `delete`. 없는 것(ENOENT)은 성공으로 본다.
    pub async fn delete(&self, key: &str) -> Result<()> {
        let removed = match self.existing_path(key).await {
            Ok(path) => fs::remove_file(path).await,
            Err(error) => Err(error),
        };
        match removed {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }
}
