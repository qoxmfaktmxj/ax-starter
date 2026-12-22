//! 업무 공용 규칙. TS `packages/core`의 같은 이름 함수와 결과가 같다.

/// 업무 문서 종류. 접두어는 TS `packages/core/document-number.ts`와 같다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentKind {
    ApprovalReceipt,
    Journal,
    PurchaseOrder,
    PurchaseReturn,
    PurchaseRfq,
    SalesOpportunity,
    SalesQuotation,
    SalesOrder,
    SalesDelivery,
    SalesInvoice,
    SalesReturn,
    Subcontract,
    TaxInvoice,
}

impl DocumentKind {
    pub const ALL: [Self; 13] = [
        Self::ApprovalReceipt,
        Self::Journal,
        Self::PurchaseOrder,
        Self::PurchaseReturn,
        Self::PurchaseRfq,
        Self::SalesOpportunity,
        Self::SalesQuotation,
        Self::SalesOrder,
        Self::SalesDelivery,
        Self::SalesInvoice,
        Self::SalesReturn,
        Self::Subcontract,
        Self::TaxInvoice,
    ];

    pub fn prefix(self) -> &'static str {
        match self {
            Self::ApprovalReceipt => "AX",
            Self::Journal => "JV",
            Self::PurchaseOrder => "PO",
            Self::PurchaseReturn => "PR",
            Self::PurchaseRfq => "RFQ",
            Self::SalesOpportunity => "OPP",
            Self::SalesQuotation => "QT",
            Self::SalesOrder => "SO",
            Self::SalesDelivery => "DN",
            Self::SalesInvoice => "SI",
            Self::SalesReturn => "SR",
            Self::Subcontract => "SC",
            Self::TaxInvoice => "TI",
        }
    }
}

/// 접두어와 8자리 이상 순번으로 문서 번호를 만든다.
pub fn document_number(kind: DocumentKind, sequence: i64) -> String {
    format!("{}-{sequence:08}", kind.prefix())
}

/// 사용자 입력을 LIKE/ILIKE 부분 일치 패턴으로 바꾼다. `%`, `_`, `\`는 글자로 취급한다.
pub fn like_contains(input: &str) -> String {
    let mut pattern = String::with_capacity(input.len() + 2);
    pattern.push('%');
    for character in input.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

/// 스프레드시트 셀 값이 수식으로 해석되지 않도록 수식 시작 문자 앞에 작은따옴표를 붙인다.
pub fn spreadsheet_text(value: Option<&str>) -> String {
    match value {
        None => String::new(),
        Some(text) if text.starts_with(['=', '+', '-', '@', '\t', '\r', '\n']) => {
            format!("'{text}")
        }
        Some(text) => text.to_owned(),
    }
}
