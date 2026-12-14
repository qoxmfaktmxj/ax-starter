-- chat/service.ts:101-106 notifyChat(): 같은 트랜잭션 안 알림(커밋할 때 전달된다).
SELECT FROM pg_notify('ax_chat_events', $1)
