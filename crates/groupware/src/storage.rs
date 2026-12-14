//! 파일 저장소 루트 확인. TS `packages/server/storage/fs.ts` `checkStorageMarker`와 같다.

use std::{
    io::{Error, ErrorKind, Result},
    path::Path,
};

use tokio::fs;

const MARKER: &str = ".ax-storage-marker";

/// 루트가 심볼릭 링크가 아닌 실제 디렉터리이고(realpath가 같다) 그 안에 표식 파일이 있는지 본다.
pub(crate) async fn check_marker(root: &Path) -> Result<()> {
    let info = fs::symlink_metadata(root).await?;
    if !info.is_dir() || !same_path(&fs::canonicalize(root).await?, root) {
        return Err(Error::new(ErrorKind::InvalidData, "Storage root invalid"));
    }
    let marker = fs::symlink_metadata(root.join(MARKER)).await?;
    if !marker.is_file() {
        return Err(Error::new(ErrorKind::NotFound, "Storage marker missing"));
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
