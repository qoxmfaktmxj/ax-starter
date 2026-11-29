#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Letter {
    pub recipient: String,
    pub subject: String,
    pub body: String,
    pub in_reply_to: Option<String>,
}

impl Letter {
    pub fn reply(address: &str, subject: &str, message_id: Option<String>) -> Self {
        let tagged = if subject
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("re:"))
        {
            subject.to_owned()
        } else {
            format!("Re: {subject}")
        };
        let mut units = 0;
        let subject = tagged
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= 200
            })
            .collect();
        Self {
            recipient: address.into(),
            subject,
            body: String::new(),
            in_reply_to: message_id,
        }
    }
    pub fn normalized(&self) -> Result<Self, Invalid> {
        let recipient = self.recipient.trim();
        let address_ok = recipient.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty() && !domain.is_empty() && !domain.contains('@')
        });
        if !address_ok
            || recipient.chars().any(char::is_whitespace)
            || recipient.encode_utf16().count() > 254
        {
            return Err(Invalid::Recipient);
        }
        let subject = self.subject.trim();
        if subject.is_empty()
            || subject.contains(['\r', '\n'])
            || subject.encode_utf16().count() > 200
        {
            return Err(Invalid::Subject);
        }
        if self.body.trim().is_empty() || self.body.encode_utf16().count() > 50_000 {
            return Err(Invalid::Body);
        }
        Ok(Self {
            recipient: recipient.into(),
            subject: subject.into(),
            ..self.clone()
        })
    }
    pub fn recover(&self, original: &Self) -> String {
        [
            (&self.recipient, &original.recipient),
            (&self.subject, &original.subject),
            (&self.body, &original.body),
        ]
        .into_iter()
        .filter(|(a, b)| a != b && !a.is_empty())
        .map(|(value, _)| value.as_str())
        .collect::<Vec<_>>()
        .join("\n")
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Invalid {
    Recipient,
    Subject,
    Body,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Attempt {
    pub id: String,
    pub letter: Letter,
}
pub(super) fn submission(
    previous: Option<&Attempt>,
    input: &Letter,
    id: impl FnOnce() -> String,
) -> Result<Attempt, Invalid> {
    if let Some(pending) = previous {
        return Ok(pending.clone());
    }
    let letter = input.normalized()?;
    Ok(Attempt { id: id(), letter })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn letter() -> Letter {
        Letter {
            recipient: " user@example.test ".into(),
            subject: " Meeting ".into(),
            body: "  First line\nSecond line ".into(),
            in_reply_to: None,
        }
    }
    #[test]
    fn replies_do_not_stack_prefixes_and_preserve_header() {
        let msg = Letter::reply(
            "reply@example.test",
            "rE: 회의",
            Some("<m@example.test>".into()),
        );
        assert_eq!(msg.subject, "rE: 회의");
        assert_eq!(msg.in_reply_to.as_deref(), Some("<m@example.test>"));
        assert!(
            Letter::reply("a@example.test", &"🟩".repeat(110), None)
                .subject
                .encode_utf16()
                .count()
                <= 200
        );
    }
    #[test]
    fn validate_before_submitting_and_preserve_body() {
        let a = letter();
        let b = a.normalized().unwrap();
        assert_eq!(b.recipient, "user@example.test");
        assert_eq!(b.subject, "Meeting");
        assert_eq!(a.body, b.body);
        assert_eq!(
            Letter {
                subject: "a\nb".into(),
                ..a.clone()
            }
            .normalized(),
            Err(Invalid::Subject)
        );
        assert_eq!(
            Letter {
                recipient: "invalid".into(),
                ..a.clone()
            }
            .normalized(),
            Err(Invalid::Recipient)
        );
        assert_eq!(
            Letter {
                body: " \n ".into(),
                ..a
            }
            .normalized(),
            Err(Invalid::Body)
        );
    }
    #[test]
    fn unknown_response_reuses_original_id_and_payload() {
        let first = submission(None, &letter(), || "first".into()).unwrap();
        let edited = Letter {
            body: "changed".into(),
            ..letter()
        };
        assert_eq!(
            submission(Some(&first), &edited, || panic!("duplicate send key")).unwrap(),
            first
        );
    }
    #[test]
    fn recovery_only_includes_user_authored_reply_fields() {
        let original = Letter::reply(
            "sender@example.test",
            "Initial subject",
            Some("<r@example.test>".into()),
        );
        assert!(original.recover(&original).is_empty());
        let changed = Letter {
            body: "답장 본문".into(),
            ..original.clone()
        };
        assert_eq!(changed.recover(&original), "답장 본문");
    }
}
