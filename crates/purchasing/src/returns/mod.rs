//! 원입고를 근거로 재고를 출고하고 청구가 있으면 채무를 상계한다.
mod dto;
mod read;
mod routes;
mod service;

pub(crate) use routes::router;
