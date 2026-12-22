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
const PRODUCTION: [(&str, &str); 5] = [
    ("APP_PROFILE", "production"),
    DB,
    ("APP_ORIGIN", "https://ax.example.test"),
    ("OIDC_ISSUER", "https://login.example.test/default"),
    ("OIDC_CLIENT_SECRET", "test-only"),
];

#[test]
fn fixture_profiles_use_local_defaults() {
    for profile in ["local", "test"] {
        let config = load(&[("APP_PROFILE", profile), DB]).unwrap();
        assert!(config.is_fixture());
        assert_eq!(config.app_origin, "http://host.docker.internal:3000");
        assert_eq!(
            config.oidc_issuer,
            "http://host.docker.internal:8090/default"
        );
        assert_eq!(config.oidc_client_secret, "local-secret");
    }
}

#[test]
fn other_profiles_require_origin_secret_and_oidc_secret() {
    let key = uuid::Uuid::new_v4().simple().to_string();
    let mut complete = PRODUCTION.to_vec();
    complete.push(("BETTER_AUTH_SECRET", &key));
    let config = load(&complete).unwrap();
    assert!(!config.is_fixture());
    assert_eq!(config.app_origin, "https://ax.example.test");
    for missing in [
        "APP_ORIGIN",
        "BETTER_AUTH_SECRET",
        "OIDC_CLIENT_SECRET",
        "OIDC_ISSUER",
    ] {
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
    let entry = format!("1:{}", uuid::Uuid::new_v4());
    for secret in ["BETTER_AUTH_SECRETS", "BETTER_AUTH_SECRET", "AUTH_SECRET"] {
        let mut vars = PRODUCTION.to_vec();
        vars.push((secret, &entry));
        let config = load(&vars);
        assert!(config.is_ok(), "{secret}");
    }
}

#[test]
fn rejects_unsafe_non_fixture_settings_without_echoing_values() {
    let signing_key = uuid::Uuid::new_v4().simple().to_string();
    let rotated = format!("2:short,1:{signing_key}");
    for (key, value) in [
        ("APP_ORIGIN", "http://ax.example.test"),
        ("APP_ORIGIN", "https://ax.example.test/path"),
        ("OIDC_ISSUER", "http://login.example.test/default"),
        ("OIDC_ISSUER", "https://user:pass@login.example.test"),
        ("OIDC_ISSUER", "https://login.example.test/?a=1"),
        ("OIDC_ISSUER", "https://login.example.test/#fragment"),
        ("OIDC_CLIENT_SECRET", "local-secret"),
        ("OIDC_CLIENT_SECRET", "   "),
        ("BETTER_AUTH_SECRET", "short"),
        ("BETTER_AUTH_SECRET", &signing_key[..31]),
        (
            "BETTER_AUTH_SECRET",
            "better-auth-secret-12345678901234567890",
        ),
        (
            "BETTER_AUTH_SECRET",
            "isolated-test-secret-012345678901234567890",
        ),
        (
            "BETTER_AUTH_SECRET",
            "local-only-change-before-any-nonlocal-use-0123456789",
        ),
        ("BETTER_AUTH_SECRETS", &rotated),
    ] {
        let mut vars = PRODUCTION.to_vec();
        vars.push(("BETTER_AUTH_SECRET", &signing_key));
        vars.push((key, value));
        let error = load(&vars).err().expect(key).to_string();
        assert!(!error.contains(value), "{key}");
    }
}

// 사설망 HTTPS 시연은 local 프로필이지만 다른 기기가 접속하므로 저장소에 공개된 서명 비밀값을 받지 않는다.
#[test]
fn https_origin_requires_a_private_signing_secret_even_in_fixture_profiles() {
    let signing_key = uuid::Uuid::new_v4().simple().to_string();
    let load_with = |secret: Option<&str>| {
        let mut vars = vec![
            ("APP_PROFILE", "local"),
            DB,
            ("APP_ORIGIN", "https://ax.example.test"),
        ];
        vars.extend(secret.map(|value| ("BETTER_AUTH_SECRET", value)));
        load(&vars)
    };
    assert!(load_with(Some(&signing_key)).unwrap().is_fixture());
    for secret in [
        None,
        Some("short"),
        Some("local-only-change-before-any-nonlocal-use-0123456789"),
    ] {
        assert!(load_with(secret).is_err(), "{secret:?}");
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
