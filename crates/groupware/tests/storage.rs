#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_groupware::storage`. TS `tests/integration/files.test.ts`의 "local fs storage" 시험(`fileStorage`,
//! `newObjectKey`, `checkStorageMarker` 직접 호출)을 옮기고 임시 파일 권한, 하드 링크 게시, 크기 검사,
//! 취소된 쓰기의 정리를 더한다. 0600 권한, 링크 수, 심볼릭 링크 시험은 unix에서만 돈다
//! (운영 컨테이너는 Linux다).

use std::{fs, io::ErrorKind, path::PathBuf, time::Duration};

use ax_groupware::storage::{FsStorage, new_object_key};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

/// 시험마다 따로 쓰는 저장소 루트(표식 포함). 끝나면 지운다.
struct Root(PathBuf);

impl Root {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("ax-groupware-storage-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".ax-storage-marker"), b"").unwrap();
        Self(root)
    }

    fn storage(&self) -> FsStorage {
        FsStorage::new(self.0.clone())
    }

    /// 키의 월 디렉터리에 남은 이름들.
    fn names(&self, key: &str) -> Vec<String> {
        let dir = self.0.join(&key[..4]).join(&key[5..7]);
        let mut names: Vec<String> = fs::read_dir(dir)
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn key() -> String {
    new_object_key(Uuid::new_v4())
}

async fn read_all(storage: &FsStorage, key: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    storage
        .get(key)
        .await
        .unwrap()
        .read_to_end(&mut bytes)
        .await
        .unwrap();
    bytes
}

#[test]
fn object_key_is_utc_year_month_and_id() {
    let id = Uuid::new_v4();
    let now = OffsetDateTime::now_utc();
    assert_eq!(
        new_object_key(id),
        format!("{}/{:02}/{id}", now.year(), u8::from(now.month()))
    );
}

#[tokio::test]
async fn roundtrips_rejects_duplicate_keys_and_deletes_repeatedly() {
    let root = Root::new();
    let storage = root.storage();
    let key = key();
    let body = b"synthetic file body";
    let stored = storage
        .put(&key, &body[..], body.len() as u64)
        .await
        .unwrap();
    assert_eq!(stored.size, body.len() as u64);
    assert_eq!(stored.sha256, format!("{:x}", Sha256::digest(body)));
    assert_eq!(read_all(&storage, &key).await, body);
    // 임시 이름은 지우고 게시한 이름만 남는다.
    assert_eq!(root.names(&key), [key[8..].to_owned()]);

    let duplicate = storage.put(&key, &b"other"[..], 5).await.unwrap_err();
    assert_eq!(duplicate.kind(), ErrorKind::AlreadyExists);
    assert_eq!(read_all(&storage, &key).await, body);
    assert_eq!(root.names(&key), [key[8..].to_owned()]);

    storage.delete(&key).await.unwrap();
    storage.delete(&key).await.unwrap();
    assert_eq!(
        storage.get(&key).await.unwrap_err().kind(),
        ErrorKind::NotFound
    );
}

#[cfg(unix)]
#[tokio::test]
async fn published_object_is_owner_only_with_one_link() {
    use std::os::unix::fs::MetadataExt;

    let root = Root::new();
    let key = key();
    root.storage().put(&key, &b"abc"[..], 3).await.unwrap();
    let info = fs::metadata(root.0.join(&key)).unwrap();
    assert_eq!(info.mode() & 0o777, 0o600);
    assert_eq!(info.nlink(), 1);
}

#[tokio::test]
async fn rejects_keys_outside_the_pattern() {
    let root = Root::new();
    let storage = root.storage();
    for bad in [
        "../escape",
        "2026/1/00000000-0000-4000-8000-000000000001",
        "2026/01/../00000000-0000-4000-8000-000000000001",
        "2026/01/00000000-0000-4000-8000-00000000000g",
        "2026/01/00000000000040008000000000000001",
    ] {
        let error = storage.get(bad).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidInput, "{bad}");
        assert_eq!(error.to_string(), "Invalid storage key");
        assert_eq!(
            storage.put(bad, &b"a"[..], 1).await.unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
        assert_eq!(
            storage.delete(bad).await.unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
    }
    // 키 형식은 대소문자를 가리지 않는다(fs.ts:10의 /i).
    storage
        .put("2099/12/ABCDEF00-0000-4000-8000-00000000000A", &b"a"[..], 1)
        .await
        .unwrap();
}

#[tokio::test]
async fn size_must_match_and_failed_writes_leave_nothing() {
    let root = Root::new();
    let storage = root.storage();
    let key = key();
    let short = storage.put(&key, &b"abc"[..], 4).await.unwrap_err();
    assert_eq!(short.to_string(), "Storage size mismatch");
    let long = storage.put(&key, &b"abcde"[..], 4).await.unwrap_err();
    assert_eq!(long.to_string(), "Storage size exceeded");
    assert!(root.names(&key).is_empty());
}

#[tokio::test]
async fn cancelled_write_removes_the_temporary_file() {
    let root = Root::new();
    let storage = root.storage();
    let key = key();
    let (mut client, server) = tokio::io::duplex(64);
    client.write_all(b"partial").await.unwrap();
    // 본문이 끝나지 않는 업로드를 시간 초과로 버린다(업로드 계층의 30초 503과 같은 취소).
    let put = storage.put(&key, server, 100);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), put)
            .await
            .is_err()
    );
    drop(client);
    assert!(root.names(&key).is_empty());
}

#[tokio::test]
async fn missing_marker_fails_reads_and_writes_but_not_delete() {
    let root = Root::new();
    let storage = root.storage();
    let key = key();
    storage.put(&key, &b"abc"[..], 3).await.unwrap();
    fs::remove_file(root.0.join(".ax-storage-marker")).unwrap();
    assert!(storage.check_marker().await.is_err());
    assert!(
        storage
            .put(&new_object_key(Uuid::new_v4()), &b"a"[..], 1)
            .await
            .is_err()
    );
    assert_eq!(
        storage.get(&key).await.unwrap_err().kind(),
        ErrorKind::NotFound
    );
    // TS delete는 ENOENT를 삼킨다(표식 lstat의 ENOENT 포함).
    storage.delete(&key).await.unwrap();
    assert!(root.0.join(&key).exists());
}

#[tokio::test]
async fn marker_that_is_not_a_file_is_invalid_even_for_delete() {
    let root = Root::new();
    let storage = root.storage();
    let marker = root.0.join(".ax-storage-marker");
    fs::remove_file(&marker).unwrap();
    fs::create_dir(&marker).unwrap();
    let error = storage.check_marker().await.unwrap_err();
    assert_eq!(error.to_string(), "Storage marker missing");
    assert_ne!(error.kind(), ErrorKind::NotFound);
    assert!(storage.delete(&key()).await.is_err());
}

#[cfg(unix)]
fn outside() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ax-fs-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_symlinked_directories_root_and_marker() {
    use std::os::unix::fs::symlink;

    let root = Root::new();
    let storage = root.storage();
    let escape = outside();
    symlink(&escape, root.0.join("2099")).unwrap();
    let id = Uuid::new_v4();
    let error = storage
        .put(&format!("2099/01/{id}"), &b"a"[..], 1)
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "Storage directory invalid");
    assert!(!escape.join("01").join(id.to_string()).exists());

    // 루트 자체가 링크면 표식 검사가 실패한다.
    let link = escape.join("root-link");
    symlink(&root.0, &link).unwrap();
    let linked = FsStorage::new(link);
    assert_eq!(
        linked.check_marker().await.unwrap_err().to_string(),
        "Storage root invalid"
    );

    // 표식이 링크여도 실패한다.
    let marker = root.0.join(".ax-storage-marker");
    fs::remove_file(&marker).unwrap();
    symlink(escape.join("target"), &marker).unwrap();
    fs::write(escape.join("target"), b"").unwrap();
    assert!(storage.check_marker().await.is_err());
    let _ = fs::remove_dir_all(&escape);
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_symlinked_object_on_read() {
    use std::os::unix::fs::symlink;

    let root = Root::new();
    let storage = root.storage();
    let key = key();
    storage.put(&key, &b"abc"[..], 3).await.unwrap();
    let escape = outside();
    let path = root.0.join(&key);
    fs::remove_file(&path).unwrap();
    fs::write(escape.join("secret"), b"secret").unwrap();
    symlink(escape.join("secret"), &path).unwrap();
    assert_eq!(
        storage.get(&key).await.unwrap_err().to_string(),
        "Storage object invalid"
    );
    let _ = fs::remove_dir_all(&escape);
}

/// TS fs.ts:93-98 `pipeline(..., { signal })`: 한도가 지나면 쓰기를 멈추고 임시 파일을 지운다.
#[tokio::test]
async fn put_until_stops_writing_at_the_deadline_and_leaves_nothing() {
    let root = Root::new();
    let storage = root.storage();
    let key = key();
    let (mut client, server) = tokio::io::duplex(64);
    client.write_all(b"partial").await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(100);
    let error = storage
        .put_until(&key, server, 100, Some(deadline))
        .await
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::TimedOut);
    drop(client);
    assert!(root.names(&key).is_empty());
    // 한도 안에 끝나면 put과 같다.
    let later = tokio::time::Instant::now() + Duration::from_secs(30);
    let stored = storage
        .put_until(&key, &b"abc"[..], 3, Some(later))
        .await
        .unwrap();
    assert_eq!(stored.size, 3);
    assert_eq!(read_all(&storage, &key).await, b"abc");
}
