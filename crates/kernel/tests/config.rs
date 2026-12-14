#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use ax_kernel::Config;

fn load(vars: &[(&str, &str)]) -> anyhow::Result<Config> {
    let vars: HashMap<String, String> = vars
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect();
    Config::from_lookup(|key| vars.get(key).cloned())
}

const DB: (&str, &str) = ("DATABASE_URL", "postgres://ax:ax@db:5432/ax_local");

#[test]
fn fixture_profiles_use_local_defaults() {
    for profile in ["local", "test"] {
        let config = load(&[("APP_PROFILE", profile), DB]).unwrap();
        assert!(config.is_fixture());
        assert_eq!(config.app_origin, "http://host.docker.internal:3000");
        assert_eq!(config.oidc_client_secret, "local-secret");
    }
}

#[test]
fn other_profiles_require_origin_secret_and_oidc_secret() {
    let complete = [
        ("APP_PROFILE", "production"),
        DB,
        ("APP_ORIGIN", "https://ax.example.test"),
        ("BETTER_AUTH_SECRET", "s"),
        ("OIDC_CLIENT_SECRET", "o"),
    ];
    let config = load(&complete).unwrap();
    assert!(!config.is_fixture());
    assert_eq!(config.app_origin, "https://ax.example.test");
    for missing in ["APP_ORIGIN", "BETTER_AUTH_SECRET", "OIDC_CLIENT_SECRET"] {
        let vars: Vec<_> = complete
            .iter()
            .copied()
            .filter(|(key, _)| *key != missing)
            .collect();
        let error = load(&vars).err().unwrap().to_string();
        assert!(error.contains(missing), "{error}");
    }
}

#[test]
fn any_auth_secret_variable_satisfies_the_secret_requirement() {
    for secret in ["BETTER_AUTH_SECRETS", "BETTER_AUTH_SECRET", "AUTH_SECRET"] {
        let config = load(&[
            ("APP_PROFILE", "production"),
            DB,
            ("APP_ORIGIN", "https://ax.example.test"),
            ("OIDC_CLIENT_SECRET", "o"),
            (secret, "1:s"),
        ]);
        assert!(config.is_ok(), "{secret}");
    }
}

#[test]
fn database_url_is_required() {
    assert!(load(&[("APP_PROFILE", "local")]).is_err());
}

// Better Auth 1.7.7 `create-context.mjs`: BETTER_AUTH_SECRETS 첫 항목, BETTER_AUTH_SECRET,
// AUTH_SECRET, 기본값 순서로 서명 secret을 고른다.
#[test]
fn signing_secret_follows_better_auth_order() {
    let secret = |vars: &[(&str, &str)]| {
        let mut all = vec![("APP_PROFILE", "test"), DB];
        all.extend_from_slice(vars);
        load(&all).map(|config| config.signing_secret)
    };
    assert_eq!(
        secret(&[
            ("BETTER_AUTH_SECRETS", " 2: new-secret , 1:old-secret"),
            ("BETTER_AUTH_SECRET", "legacy"),
        ])
        .unwrap(),
        "new-secret"
    );
    assert_eq!(
        secret(&[("BETTER_AUTH_SECRET", "legacy"), ("AUTH_SECRET", "auth")]).unwrap(),
        "legacy"
    );
    assert_eq!(secret(&[("AUTH_SECRET", "auth")]).unwrap(), "auth");
    assert_eq!(
        secret(&[]).unwrap(),
        "better-auth-secret-12345678901234567890"
    );
    for invalid in ["no-colon", "1:", "1:a,2", "1:a,"] {
        assert!(
            secret(&[("BETTER_AUTH_SECRETS", invalid)]).is_err(),
            "{invalid}"
        );
    }
}

#[test]
fn file_root_defaults_to_data_files_and_is_absolute() {
    let config = load(&[("APP_PROFILE", "test"), DB]).unwrap();
    assert_eq!(
        config.file_root,
        std::path::absolute("/data/files").unwrap()
    );

    let config = load(&[("APP_PROFILE", "test"), DB, ("FILE_ROOT", "files")]).unwrap();
    assert!(config.file_root.is_absolute());
    assert!(config.file_root.ends_with("files"));
}

/// TS `mail/account.ts`: `AX_MAIL_CONFIG_FILE`(빈 값은 없음), `AX_MAIL_FIXTURE === "1"`.
#[test]
fn mail_settings_follow_ts_environment() {
    let config = load(&[("APP_PROFILE", "test"), DB]).unwrap();
    assert!(config.mail_config_file.is_none());
    assert!(!config.mail_fixture);
    let config = load(&[
        ("APP_PROFILE", "test"),
        DB,
        ("AX_MAIL_CONFIG_FILE", "/run/mail.json"),
        ("AX_MAIL_FIXTURE", "1"),
    ])
    .unwrap();
    assert_eq!(
        config.mail_config_file.as_deref(),
        Some(std::path::Path::new("/run/mail.json"))
    );
    assert!(config.mail_fixture);
    for value in ["", "true", "01", " 1"] {
        let config = load(&[
            ("APP_PROFILE", "test"),
            DB,
            ("AX_MAIL_CONFIG_FILE", ""),
            ("AX_MAIL_FIXTURE", value),
        ])
        .unwrap();
        assert!(config.mail_config_file.is_none());
        assert!(!config.mail_fixture, "{value:?}");
    }
}
