DELETE FROM operation_receipts WHERE (business_id,actor_id,request_key) IN (
  SELECT business_id,actor_id,request_key FROM operation_receipts
  WHERE created_at < unixepoch('subsec')*1000-172800000 LIMIT 200
);
