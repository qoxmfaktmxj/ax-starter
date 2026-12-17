//! `packages/contracts/sales-tax-invoice.ts`의 입력 계약.
use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, js_number, js_trim, nested, optional, validation_problem},
};
use serde_json::{Map, Value, json};

#[derive(Debug, Clone)]
pub(crate) struct Buyer {
    pub registration_no: String,
    pub name: String,
    pub representative: String,
    pub address: String,
}

#[derive(Debug, Clone)]
pub(crate) enum TaxAction {
    Create {
        invoice_id: String,
        issue_date: String,
        buyer: Buyer,
    },
    Amend {
        original_id: String,
        /// `RETURN`, `CONTRACT_CANCEL`, `PRICE_CHANGE`, `ERROR_CORRECTION`
        reason: &'static str,
        issue_date: Option<String>,
        credit_id: Option<String>,
        supply_amount: Option<String>,
        buyer: Option<Buyer>,
    },
    Issue {
        id: String,
        row_version: i64,
    },
    Transmit {
        id: String,
        row_version: i64,
        approval_no: String,
    },
    Cancel {
        id: String,
        row_version: i64,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct TaxCommand {
    pub request_id: String,
    pub org_id: String,
    pub action: TaxAction,
}

// ---- 헬퍼 함수 ----

/// `z.iso.date()` + `!starts_with("0000-")`
fn issue_date_field(f: &mut Fields<'_>) -> Option<String> {
    let d = f.iso_date("issueDate")?;
    if d.starts_with("0000-") {
        f.fail("issueDate", "유효한 작성일자를 입력하세요.");
        return None;
    }
    Some(d)
}

/// `/^-?[1-9]\d{0,15}$/`
fn is_supply_amount(v: &str) -> bool {
    let rest = v.strip_prefix('-').unwrap_or(v);
    !rest.is_empty()
        && rest.len() <= 16
        && matches!(rest.as_bytes().first(), Some(b'1'..=b'9'))
        && rest[1..].bytes().all(|b| b.is_ascii_digit())
}

/// `/^\d{10}$/`
fn is_registration_no(v: &str) -> bool {
    v.len() == 10 && v.bytes().all(|b| b.is_ascii_digit())
}

/// `/^(|[0-9A-Za-z]+(-[0-9A-Za-z]+){0,3})$/`
fn is_approval_no(text: &str) -> bool {
    if text.is_empty() {
        return true;
    }
    let parts: Vec<&str> = text.split('-').collect();
    parts.len() <= 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// `approvalNo`: absent → "", present → trim → regex → max(30)
fn approval_no_field(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<String> {
    if !obj.contains_key("approvalNo") {
        return Some(String::new());
    }
    let raw = f.string("approvalNo")?;
    let text = js_trim(raw);
    let mut ok = true;
    if !is_approval_no(text) {
        f.fail("approvalNo", "승인번호 형식을 확인하세요.");
        ok = false;
    }
    if text.chars().count() > 30 {
        f.fail(
            "approvalNo",
            "Too big: expected string to have <=30 characters",
        );
        ok = false;
    }
    if ok { Some(text.to_owned()) } else { None }
}

/// `taxInvoiceBuyer` strictObject
fn parse_buyer<'a>(h: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<Buyer> {
    let registration_no = match h.string("registrationNo") {
        Some(val) => {
            if is_registration_no(val) {
                Some(val.to_owned())
            } else {
                h.fail(
                    "registrationNo",
                    "사업자등록번호는 숫자 10자리로 입력하세요.",
                );
                None
            }
        }
        None => None,
    };
    let name = h.trimmed("name", 1, 120);
    let representative = h.trimmed("representative", 1, 30);
    let address = if obj.contains_key("address") {
        h.trimmed("address", 0, 150)
    } else {
        Some(String::new())
    };
    h.strict(&["registrationNo", "name", "representative", "address"]);
    Some(Buyer {
        registration_no: registration_no?,
        name: name?,
        representative: representative?,
        address: address?,
    })
}

impl TaxCommand {
    /// `salesTaxInvoiceCommand.parse(body)`.
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        // z.union: 모든 선택지가 중단(형식 오류, 판별값 불일치)이면 경로 [] "Invalid input" 하나만 남는다.
        // 판별값이 맞는 선택지의 오류가 모두 계속 가능한 검사 오류이면 그 선택지의 오류를 그대로 돌려준다.
        let union = || validation_problem([(vec![], "Invalid input".to_owned())]);
        let Ok(obj) = expect_object(raw) else {
            return Err(union());
        };
        let mut f = Fields::new(obj);
        // Boolean(input.x): 형식 검사에 실패해도 값은 남아 refine이 본다.
        let truthy = |key: &str| match obj.get(key) {
            Some(Value::String(s)) => !s.is_empty(),
            Some(Value::Null | Value::Bool(false)) | None => false,
            Some(_) => true,
        };

        // z.union: bad action → path [], "Invalid input"
        let action_str = obj.get("action").and_then(Value::as_str);
        if !matches!(
            action_str,
            Some("create" | "amend" | "issue" | "transmit" | "cancel")
        ) {
            return Err(validation_problem([(vec![], "Invalid input".to_owned())]));
        }

        let request_id = f.uuid("requestId");
        let org_id = f.uuid("orgId");

        let action = match action_str {
            Some("create") => {
                let invoice_id = f.uuid("invoiceId");
                let issue_date = issue_date_field(&mut f);
                let buyer_v = nested(&mut f, obj, "buyer", parse_buyer);
                if f.aborted() {
                    return Err(union());
                }
                f.finish(|| {
                    Some(TaxAction::Create {
                        invoice_id: invoice_id?,
                        issue_date: issue_date?,
                        buyer: buyer_v?,
                    })
                })?
            }
            Some("amend") => {
                let original_id = f.uuid("originalId");
                let reason = f.one_of(
                    "reason",
                    &[
                        "RETURN",
                        "CONTRACT_CANCEL",
                        "PRICE_CHANGE",
                        "ERROR_CORRECTION",
                    ],
                );
                let issue_date =
                    optional(obj.contains_key("issueDate"), || issue_date_field(&mut f));
                let credit_id = optional(obj.contains_key("creditId"), || f.uuid("creditId"));
                let supply_amount = optional(obj.contains_key("supplyAmount"), || {
                    let val = f.string("supplyAmount")?;
                    if is_supply_amount(val) {
                        Some(val.to_owned())
                    } else {
                        f.fail(
                            "supplyAmount",
                            "변동 공급가액은 0이 아닌 원 단위 정수로 입력하세요.",
                        );
                        None
                    }
                });
                let buyer_v = optional(obj.contains_key("buyer"), || {
                    nested(&mut f, obj, "buyer", parse_buyer)
                });
                // 3개 refine (abort 없을 때만)
                if !f.aborted() {
                    // refine 1: ERROR_CORRECTION → !issueDate && Boolean(buyer)
                    //           else → Boolean(issueDate) && !buyer
                    let valid1 = match reason {
                        Some("ERROR_CORRECTION") => !truthy("issueDate") && truthy("buyer"),
                        Some(_) => truthy("issueDate") && !truthy("buyer"),
                        None => true,
                    };
                    if !valid1 {
                        f.fail_path(
                            vec![],
                            "착오 정정은 정정할 공급받는자만, 그 밖의 사유는 작성일자를 입력하세요.",
                        );
                    }
                    // refine 2: (reason="RETURN") === Boolean(creditId)
                    let valid2 = match reason {
                        Some(r) => (r == "RETURN") == truthy("creditId"),
                        None => true,
                    };
                    if !valid2 {
                        f.fail_path(vec![], "환입은 연결할 반품 크레딧을 선택하세요.");
                    }
                    // refine 3: (reason="PRICE_CHANGE") === Boolean(supplyAmount)
                    let valid3 = match reason {
                        Some(r) => (r == "PRICE_CHANGE") == truthy("supplyAmount"),
                        None => true,
                    };
                    if !valid3 {
                        f.fail_path(vec![], "공급가액 변동은 증감할 금액을 입력하세요.");
                    }
                }
                if f.aborted() {
                    return Err(union());
                }
                f.finish(|| {
                    Some(TaxAction::Amend {
                        original_id: original_id?,
                        reason: reason?,
                        issue_date: issue_date?,
                        credit_id: credit_id?,
                        supply_amount: supply_amount?,
                        buyer: buyer_v?,
                    })
                })?
            }
            Some("issue") => {
                let id = f.uuid("id");
                let row_version = f.positive("rowVersion", None);
                if f.aborted() {
                    return Err(union());
                }
                f.finish(|| {
                    Some(TaxAction::Issue {
                        id: id?,
                        row_version: row_version?,
                    })
                })?
            }
            Some("transmit") => {
                let id = f.uuid("id");
                let row_version = f.positive("rowVersion", None);
                let approval_no = approval_no_field(&mut f, obj);
                if f.aborted() {
                    return Err(union());
                }
                f.finish(|| {
                    Some(TaxAction::Transmit {
                        id: id?,
                        row_version: row_version?,
                        approval_no: approval_no?,
                    })
                })?
            }
            Some("cancel") => {
                let id = f.uuid("id");
                let row_version = f.positive("rowVersion", None);
                if f.aborted() {
                    return Err(union());
                }
                f.finish(|| {
                    Some(TaxAction::Cancel {
                        id: id?,
                        row_version: row_version?,
                    })
                })?
            }
            _ => unreachable!(),
        };

        Ok(TaxCommand {
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            action,
        })
    }

    pub fn hash_input(&self) -> Value {
        match &self.action {
            TaxAction::Create {
                invoice_id,
                issue_date,
                buyer,
            } => json!({
                "action": "create",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "invoiceId": invoice_id,
                "issueDate": issue_date,
                "buyer": {
                    "registrationNo": buyer.registration_no,
                    "name": buyer.name,
                    "representative": buyer.representative,
                    "address": buyer.address,
                },
            }),
            TaxAction::Amend {
                original_id,
                reason,
                issue_date,
                credit_id,
                supply_amount,
                buyer,
            } => {
                let mut map = Map::new();
                map.insert("action".into(), json!("amend"));
                map.insert("requestId".into(), json!(self.request_id));
                map.insert("orgId".into(), json!(self.org_id));
                map.insert("originalId".into(), json!(original_id));
                map.insert("reason".into(), json!(reason));
                if let Some(d) = issue_date {
                    map.insert("issueDate".into(), json!(d));
                }
                if let Some(c) = credit_id {
                    map.insert("creditId".into(), json!(c));
                }
                if let Some(a) = supply_amount {
                    map.insert("supplyAmount".into(), json!(a));
                }
                if let Some(b) = buyer {
                    map.insert(
                        "buyer".into(),
                        json!({
                            "registrationNo": b.registration_no,
                            "name": b.name,
                            "representative": b.representative,
                            "address": b.address,
                        }),
                    );
                }
                Value::Object(map)
            }
            TaxAction::Issue { id, row_version } => json!({
                "action": "issue",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "id": id,
                "rowVersion": row_version,
            }),
            TaxAction::Transmit {
                id,
                row_version,
                approval_no,
            } => json!({
                "action": "transmit",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "id": id,
                "rowVersion": row_version,
                "approvalNo": approval_no,
            }),
            TaxAction::Cancel { id, row_version } => json!({
                "action": "cancel",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "id": id,
                "rowVersion": row_version,
            }),
        }
    }

    pub fn name(&self) -> &'static str {
        match &self.action {
            TaxAction::Create { .. } => "create",
            TaxAction::Amend { .. } => "amend",
            TaxAction::Issue { .. } => "issue",
            TaxAction::Transmit { .. } => "transmit",
            TaxAction::Cancel { .. } => "cancel",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TaxQuery {
    pub org_id: Option<String>,
    pub page: i64,
    pub mismatch: bool,
}

impl TaxQuery {
    /// `salesTaxInvoiceQuery.parse(Object.fromEntries(searchParams))`.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);

        let org_id = f.optional_uuid("orgId");

        let page = if let Some(Value::String(s)) = obj.get("page") {
            let n = js_number(s);
            f.checked_int("page", n, 1., Some(10_000.))
        } else {
            Some(1i64)
        };

        let mismatch = if obj.contains_key("mismatch") {
            match obj.get("mismatch").and_then(Value::as_str) {
                Some("1") => true,
                _ => {
                    f.abort("mismatch", "Invalid input: expected \"1\"");
                    false
                }
            }
        } else {
            false
        };

        f.finish(|| {
            Some(TaxQuery {
                org_id: org_id?,
                page: page?,
                mismatch,
            })
        })
    }
}
