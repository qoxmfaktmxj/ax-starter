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
