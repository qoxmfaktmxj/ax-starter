-- 공정마다 배정된 BOM 자재와 지금까지 투입한 수량.
SELECT
  p.job_card_id AS operation_id,
  i.id AS item_id,
  i.code,
  i.name,
  i.unit,
  trim_scale(m.quantity::numeric)::text AS "quantity!",
  EXISTS (
    SELECT 1 FROM inventory_lot_tracking t WHERE t.org_id = w.org_id AND t.item_id = i.id
  ) AS "tracked!",
  trim_scale(coalesce((
    SELECT sum(e.quantity) FROM mes_live_events e WHERE e.operation_id = p.job_card_id AND e.item_id = i.id
  ), 0))::text AS "fed!"
FROM mes_operations p
JOIN manufacturing_orders w ON w.id = p.order_id
JOIN manufacturing_boms b ON b.id = w.bom_id
CROSS JOIN LATERAL jsonb_to_recordset(b.materials) AS m("itemId" uuid, quantity text)
JOIN manufacturing_items i ON i.id = m."itemId"
WHERE p.order_id = ANY($1) AND i.id = ANY(p.material_ids)
ORDER BY i.code
