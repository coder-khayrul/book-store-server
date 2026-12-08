
const express = require("express");
const cors = require("cors");
require("dotenv").config();
const db = require("./db");

const app = express();
let bookAuthorSchema;

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.send("Online Book Store API is running!");
});

async function getBookAuthorSchema() {
  if (bookAuthorSchema) return bookAuthorSchema;

  const [columns] = await db.execute("SHOW COLUMNS FROM books");
  const columnNames = new Set(columns.map((column) => column.Field));
  if (columnNames.has("author")) {
    bookAuthorSchema = { authorExpression: "b.author", authorsJoin: "" };
  } else if (columnNames.has("author_id")) {
    bookAuthorSchema = {
      authorExpression: "a.author_name",
      authorsJoin: "LEFT JOIN authors a ON a.author_id = b.author_id",
    };
  } else {
    throw new Error("The books table must have an author or author_id column.");
  }

  return bookAuthorSchema;
}

app.get("/api/books", async (req, res, next) => {
  try {
    const { authorExpression, authorsJoin } = await getBookAuthorSchema();
    const [books] = await db.execute(
      `SELECT b.book_id, b.title, ${authorExpression} AS author, b.description,
              b.category, b.price, b.is_stock, b.image, b.gallery_images,
              b.cover_image, b.quantity
       FROM books b
       ${authorsJoin}
       ORDER BY b.book_id DESC`
    );
    res.json(books);
  } catch (error) {
    next(error);
  }
});

app.get("/api/books/:id", async (req, res, next) => {
  const bookId = Number(req.params.id);
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    return res.status(400).json({ error: "Book ID must be a positive integer." });
  }

  try {
    const { authorExpression, authorsJoin } = await getBookAuthorSchema();
    const [books] = await db.execute(
      `SELECT b.book_id, b.title, ${authorExpression} AS author, b.description,
              b.category, b.price, b.is_stock, b.image, b.gallery_images,
              b.cover_image, b.quantity
       FROM books b
       ${authorsJoin}
       WHERE b.book_id = ?`,
      [bookId]
    );

    if (books.length === 0) {
      return res.status(404).json({ error: "Book not found." });
    }

    return res.json(books[0]);
  } catch (error) {
    return next(error);
  }
});

app.use((req, res) => {
  res.status(404).json({ error: "Route not found." });
});

app.use((error, req, res, next) => {
  console.error("API request failed:", error);
  if (res.headersSent) {
    return next(error);
  }
  return res.status(500).json({ error: "The server could not complete the request." });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});