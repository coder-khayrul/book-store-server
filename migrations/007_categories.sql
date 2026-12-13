CREATE TABLE categories (
  category_id INT NOT NULL AUTO_INCREMENT,
  category_name VARCHAR(100) NOT NULL,
  PRIMARY KEY (category_id),
  UNIQUE KEY uq_categories_name (category_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO categories (category_name)
SELECT MIN(TRIM(category))
FROM books
WHERE category IS NOT NULL AND TRIM(category) <> ''
GROUP BY LOWER(TRIM(category));

ALTER TABLE books
  ADD COLUMN category_id INT NULL AFTER category;

UPDATE books b
JOIN categories c
  ON LOWER(TRIM(c.category_name)) = LOWER(TRIM(b.category))
SET b.category_id = c.category_id;

ALTER TABLE books
  ADD KEY idx_books_category_id (category_id),
  ADD CONSTRAINT fk_books_category
    FOREIGN KEY (category_id) REFERENCES categories (category_id)
    ON UPDATE CASCADE
    ON DELETE RESTRICT;
