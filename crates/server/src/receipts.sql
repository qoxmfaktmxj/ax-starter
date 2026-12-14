SELECT r.id,
       to_char(r.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "received_at!",
       a.organization, 'PO-' || lpad(p.number::text, greatest(8, length(p.number::text)), '0') AS "number!", l.code, l.name, l.unit, r.quantity, r.location
FROM purchase_receipts r
JOIN purchase_orders p ON p.id = r.order_id
JOIN approval_requests a ON a.id = p.approval_id
JOIN purchase_lines l ON l.approval_id = a.id AND l.source_line_id = r.source_line_id
WHERE ($1::uuid IS NULL OR a.org_id = $1)
ORDER BY r.received_at DESC, r.id DESC
LIMIT 21 OFFSET $2
