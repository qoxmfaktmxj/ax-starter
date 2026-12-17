//! 영업 기회부터 견적, 수주, 납품, 청구, 반품과 세금계산서까지의 판매 문서.
mod access;
mod dto;
mod returns;
mod routes;
mod service;
mod tax_dto;
mod tax_invoices;

pub use routes::router;

#[cfg(test)]
mod vectors;
