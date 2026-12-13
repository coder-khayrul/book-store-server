ALTER TABLE customers
  DROP INDEX uq_customers_firebase_uid,
  DROP COLUMN firebase_uid;
