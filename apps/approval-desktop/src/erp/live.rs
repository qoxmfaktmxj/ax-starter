use super::*;
use crate::api::Api;
use serde_json::json;

struct Actor(Client);
impl std::ops::Deref for Actor {
    type Target = Client;
    fn deref(&self) -> &Client {
        &self.0
    }
}
impl Drop for Actor {
    fn drop(&mut self) {
        let _ = self.api.logout(&self.session);
    }
}
fn actor(name: &str, pw: &str) -> Actor {
    let api = Api::new();
    let session = api.login(name, pw).expect("fixture login");
    Actor(Client::connect(api, session).expect("fixture authorization"))
}
fn mutate(c: &Client, path: String, body: Value) -> Value {
    Command::new(path, body).send(c).expect("fixture mutation")
}

#[test]
#[ignore = "requires the isolated synthetic ERP test server"]
fn isolated_purchase_through_split_orders_and_idempotent_receipts() {
    assert_eq!(
        std::env::var("AX_APPROVALS_PROFILE").as_deref(),
        Ok("benchmark")
    );
    assert_eq!(
        std::env::var("AX_WORKSPACE_TEST_PORT").as_deref(),
        Ok("3197")
    );
    let pw = std::env::var("LOCAL_FIXTURE_PASSWORD").expect("fixture password");
    let requester = actor("purchase-user", &pw);
    let manager = actor("org-manager", &pw);
    let final_approver = actor("purchase-manager", &pw);
    let buyer = actor("purchase-buyer", &pw);
    let queue: Value = requester.get("/api/purchase-requests").unwrap();
    let item = &queue["items"][0]["id"];
    let line = Uuid::new_v4().to_string();
    let body = json!({"lines":[{"id":line,"itemId":item,"quantity":8}]});
    let save = Command::new("/api/purchase-requests".into(), body);
    let saved = save.send::<Value>(&requester).unwrap();
    assert_eq!(save.send::<Value>(&requester).unwrap(), saved);
    let draft = saved["id"].as_str().unwrap();
    let stale = Command::new(
        "/api/purchase-requests".into(),
        json!({"id":draft,"rowVersion":saved["rowVersion"].as_i64().unwrap()+1,"lines":[{"id":line,"itemId":item,"quantity":8}]}),
    );
    assert_eq!(
        stale.send::<Value>(&requester).unwrap_err().status(),
        Some(409)
    );
    let review: Value = requester
        .get(&format!("/api/purchase-requests/{draft}/review"))
        .unwrap();
    let submit = Command::new(
        format!("/api/purchase-requests/{draft}/submit"),
        json!({"rowVersion":review["rowVersion"],"reviewToken":review["reviewToken"]}),
    );
    let submitted = submit.send::<Value>(&requester).unwrap();
    let doc = submitted["id"].as_str().unwrap();
    assert_eq!(submit.send::<Value>(&requester).unwrap()["id"], doc);
    for signer in [&manager, &final_approver] {
        let detail: Value = signer.get(&format!("/api/approvals/{doc}")).unwrap();
        mutate(
            signer,
            format!("/api/approvals/{doc}/decision"),
            json!({"rowVersion":detail["rowVersion"],"decision":"APPROVED"}),
        );
    }
    let q: Value = buyer.get("/api/purchase-orders?page=1").unwrap();
    assert!(q["rows"].as_array().unwrap().iter().any(|x| x["id"] == doc));
    let suppliers = q["suppliers"].as_array().unwrap();
    assert!(suppliers.len() >= 2);
    let path = format!("/api/purchase-requests/{doc}/orders");
    let fulfill = format!("/api/purchase-requests/{doc}/fulfillment");
    let first = mutate(
        &buyer,
        path.clone(),
        json!({"supplierId":suppliers[0]["id"],"lines":[{"sourceLineId":line,"quantity":3}]}),
    );
    let second = mutate(
        &buyer,
        path.clone(),
        json!({"supplierId":suppliers[1]["id"],"lines":[{"sourceLineId":line,"quantity":5}]}),
    );
    assert_ne!(first["id"], second["id"]);
    let confirm = json!({"action":"confirm","orderId":first["id"]});
    assert_eq!(
        Command::new(fulfill.clone(), confirm.clone())
            .send::<Value>(&requester)
            .unwrap_err()
            .status(),
        Some(403)
    );
    mutate(&buyer, fulfill.clone(), confirm);
    let receive = Command::new(
        fulfill.clone(),
        json!({"action":"receive","orderId":first["id"],"sourceLineId":line,"quantity":2,"location":"GPUI-WH-A"}),
    );
    let receipt = receive.send::<Value>(&buyer).unwrap();
    assert_eq!(receive.send::<Value>(&buyer).unwrap()["id"], receipt["id"]);
    let source: Value = buyer.get(&path).unwrap();
    assert_eq!(source["lines"][0]["remaining"], 0);
    let order = source["orders"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == first["id"])
        .unwrap();
    assert_eq!(order["lines"][0]["received"], 2);
    let over = Command::new(
        fulfill,
        json!({"action":"receive","orderId":first["id"],"sourceLineId":line,"quantity":2,"location":"GPUI-WH-A"}),
    );
    assert_eq!(over.send::<Value>(&buyer).unwrap_err().status(), Some(409));
    let ledger: Value = buyer.get("/api/purchase-receipts?page=1").unwrap();
    let matches: Vec<_> = ledger["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["id"] == receipt["id"])
        .collect();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["quantity"], 2);
    assert_eq!(matches[0]["location"], "GPUI-WH-A");
}
