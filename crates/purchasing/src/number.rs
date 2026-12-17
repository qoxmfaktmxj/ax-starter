use ax_kernel::rules::{DocumentKind, document_number};

pub fn po_number(sequence: i64) -> String {
    document_number(DocumentKind::PurchaseOrder, sequence)
}

#[test]
fn po_number_matches_purchase_order_contract() {
    assert_eq!(po_number(1), "PO-00000001");
    assert_eq!(po_number(123_456_789), "PO-123456789");
}
