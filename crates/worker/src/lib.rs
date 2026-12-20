//! Rust Worker(spec D12, Task 9.1). 출력 작업 선점과 실행, 주기 작업.
//! Node Worker(`apps/worker/index.ts`)의 출력과 주기 작업을 대신한다. 채팅 실시간은 ax-server가 맡는다.
pub mod exports;
pub mod periodic;
pub mod render;
