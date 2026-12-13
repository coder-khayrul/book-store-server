
const express = require("express");
const cors = require("cors");
require("dotenv").config();
const db = require("./db");
const { applicationDefault, getApps, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

const app = express();
let bookAuthorSchema;

const firebaseProjectId = process.env.FIREBASE_PROJECT_ID
  || process.env.GCLOUD_PROJECT
  || process.env.GOOGLE_CLOUD_PROJECT;

if (!firebaseProjectId) {
  throw new Error("Set FIREBASE_PROJECT_ID in the server environment to your Firebase project ID.");
}

if (getApps().length === 0) {
  initializeApp({
    credential: applicationDefault(),
    projectId: firebaseProjectId,
  });
}
const firebaseAuth = getAuth();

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
    bookAuthorSchema = {
      authorExpression: "b.author",
      authorsJoin: "",
      authorBookMatch: "LOWER(TRIM(b.author)) = LOWER(TRIM(a.author_name))",
    };
  } else if (columnNames.has("author_id")) {
    bookAuthorSchema = {
      authorExpression: "a.author_name",
      authorsJoin: "LEFT JOIN authors a ON a.author_id = b.author_id",
      authorBookMatch: "b.author_id = a.author_id",
    };
  } else {
    throw new Error("The books table must have an author or author_id column.");
  }

  return bookAuthorSchema;
}

async function getWeeklyFeaturedBooks() {
  const { authorExpression, authorsJoin } = await getBookAuthorSchema();
  const [books] = await db.execute(
    `SELECT b.book_id, b.title, ${authorExpression} AS author, b.description,
            b.category, b.price, b.is_stock, b.image, b.gallery_images,
            b.quantity, b.love_count
     FROM books b
     ${authorsJoin}
     ORDER BY b.love_count DESC, b.book_id DESC
     LIMIT 4`
  );

  return books.map((book) => ({
    ...book,
    love_count: Number(book.love_count),
  }));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function requireFirebaseUser(message = "Sign in before placing an order.") {
  return async (req, res, next) => {
    const authorization = req.get("authorization") || "";
    const [scheme, token] = authorization.split(" ");
    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ error: message });
    }

    try {
      req.user = await firebaseAuth.verifyIdToken(token);
      return next();
    } catch (error) {
      if (typeof error.code === "string" && error.code.startsWith("auth/")) {
        return res.status(401).json({ error: "Your session is invalid or expired. Please sign in again." });
      }
      return next(error);
    }
  };
}

async function setBookLove(req, res, next, liked) {
  const bookId = Number(req.params.id);
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    return res.status(400).json({ error: "Book ID must be a positive integer." });
  }

  try {
    const [books] = await db.execute("SELECT book_id FROM books WHERE book_id = ?", [bookId]);
    if (books.length === 0) {
      return res.status(404).json({ error: "Book not found." });
    }

    const updateQuery = liked
      ? "UPDATE books SET love_count = love_count + 1 WHERE book_id = ?"
      : "UPDATE books SET love_count = CASE WHEN love_count > 0 THEN love_count - 1 ELSE 0 END WHERE book_id = ?";
    await db.execute(updateQuery, [bookId]);
    const [[updatedBook]] = await db.execute(
      "SELECT love_count FROM books WHERE book_id = ?",
      [bookId]
    );

    return res.json({
      loveCount: Number(updatedBook.love_count),
      books: await getWeeklyFeaturedBooks(),
    });
  } catch (error) {
    return next(error);
  }
}

function validateOrderRequest(body) {
  if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
    throw httpError(400, "Add at least one book to your cart before placing an order.");
  }
  if (body.paymentMethod !== "cash_on_delivery") {
    throw httpError(400, "Cash on delivery is the only available payment method.");
  }

  const bookIds = new Set();
  const items = body.items.map((item) => {
    if (
      !item
      || !Number.isSafeInteger(item.bookId)
      || item.bookId < 1
      || !Number.isSafeInteger(item.quantity)
      || item.quantity < 1
      || bookIds.has(item.bookId)
    ) {
      throw httpError(400, "The cart contains an invalid book or quantity.");
    }
    bookIds.add(item.bookId);
    return { bookId: item.bookId, quantity: item.quantity };
  });

  const input = body.shippingAddress;
  const fields = {
    customerName: { value: input?.fullName, maxLength: 120, minLength: 2 },
    customerPhone: { value: input?.phone, maxLength: 40, minLength: 6 },
    deliveryAddress: { value: input?.address, maxLength: 500, minLength: 5 },
    deliveryCity: { value: input?.city, maxLength: 120, minLength: 2 },
    deliveryPostalCode: { value: input?.postalCode, maxLength: 20, minLength: 3 },
  };
  const shippingAddress = {};

  for (const [field, { value, maxLength, minLength }] of Object.entries(fields)) {
    if (typeof value !== "string") {
      throw httpError(400, "Complete all delivery address fields.");
    }
    const trimmedValue = value.trim();
    if (trimmedValue.length < minLength || trimmedValue.length > maxLength) {
      throw httpError(400, "One or more delivery address fields have an invalid length.");
    }
    shippingAddress[field] = trimmedValue;
  }

  return { items, shippingAddress };
}

async function getOrCreateCustomer(connection, user, shippingAddress) {
  const email = typeof user.email === "string" ? user.email.trim() : "";
  if (!email || email.length > 254) {
    throw httpError(400, "A valid email address is required to place an order.");
  }
  if (user.email_verified !== true) {
    throw httpError(403, "Verify your email address before placing an order.");
  }

  const [firstName, ...lastNameParts] = shippingAddress.customerName.split(/\s+/);
  const customerFields = [
    firstName,
    lastNameParts.join(" "),
    shippingAddress.customerPhone,
    shippingAddress.deliveryAddress,
  ];

  const [emailCustomers] = await connection.execute(
    "SELECT customer_id FROM customers WHERE email = ? FOR UPDATE",
    [email]
  );
  if (emailCustomers.length > 0) {
    const customer = emailCustomers[0];
    await connection.execute(
      `UPDATE customers SET first_name = ?, last_name = ?, phone = ?, address = ?
       WHERE customer_id = ?`,
      [...customerFields, customer.customer_id]
    );
    return customer.customer_id;
  }

  const [customerResult] = await connection.execute(
    `INSERT INTO customers (
       first_name, last_name, email, password, phone, address
     ) VALUES (?, ?, ?, NULL, ?, ?)`,
    [
      firstName,
      lastNameParts.join(" "),
      email,
      shippingAddress.customerPhone,
      shippingAddress.deliveryAddress,
    ]
  );
  return customerResult.insertId;
}

function centsToAmount(cents) {
  return (cents / 100).toFixed(2);
}

app.get("/api/books", async (req, res, next) => {
  try {
    const { authorExpression, authorsJoin } = await getBookAuthorSchema();
    const [books] = await db.execute(
      `SELECT b.book_id, b.title, ${authorExpression} AS author, b.description,
              b.category, b.price, b.is_stock, b.image, b.gallery_images,
              b.quantity, b.love_count
       FROM books b
       ${authorsJoin}
       ORDER BY b.book_id DESC`
    );
    return res.json(books.map((book) => ({
      ...book,
      love_count: Number(book.love_count),
    })));
  } catch (error) {
    next(error);
  }
});

app.get("/api/books/weekly-featured", async (req, res, next) => {
  try {
    return res.json({ books: await getWeeklyFeaturedBooks() });
  } catch (error) {
    return next(error);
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
              b.quantity, b.love_count
       FROM books b
       ${authorsJoin}
       WHERE b.book_id = ?`,
      [bookId]
    );

    if (books.length === 0) {
      return res.status(404).json({ error: "Book not found." });
    }

    return res.json({ ...books[0], love_count: Number(books[0].love_count) });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/api/books/:id/love",
  requireFirebaseUser("Sign in to love a book."),
  (req, res, next) => setBookLove(req, res, next, true)
);

app.delete(
  "/api/books/:id/love",
  requireFirebaseUser("Sign in to love a book."),
  (req, res, next) => setBookLove(req, res, next, false)
);

app.get("/api/authors", async (req, res, next) => {
  try {
    const { authorBookMatch } = await getBookAuthorSchema();
    const [authors] = await db.execute(
      `SELECT author_id AS authorId, author_name AS authorName,
              biography, image_url AS imageUrl,
              (SELECT COUNT(*) FROM books b WHERE ${authorBookMatch}) AS bookCount
       FROM authors a
       ORDER BY a.author_name ASC`
    );
    return res.json(authors);
  } catch (error) {
    return next(error);
  }
});

app.get("/api/stats", async (req, res, next) => {
  try {
    const [rows] = await db.execute(
      `SELECT
         (SELECT COUNT(*) FROM books) AS bookCount,
         (SELECT COUNT(*) FROM authors) AS authorCount,
         (SELECT COUNT(DISTINCT category) FROM books
          WHERE category IS NOT NULL AND TRIM(category) <> '') AS categoryCount,
         (SELECT COUNT(*) FROM customers) AS customerCount`
    );
    const stats = {
      bookCount: Number(rows[0].bookCount),
      authorCount: Number(rows[0].authorCount),
      categoryCount: Number(rows[0].categoryCount),
      customerCount: Number(rows[0].customerCount),
    };

    if (Object.values(stats).some((count) => !Number.isSafeInteger(count) || count < 0)) {
      throw new Error("The database returned invalid store statistics.");
    }

    return res.json(stats);
  } catch (error) {
    return next(error);
  }
});

app.get("/api/orders", requireFirebaseUser(), async (req, res, next) => {
  try {
    if (req.user.email_verified !== true || typeof req.user.email !== "string") {
      throw httpError(403, "Verify your email address to view your order history.");
    }

    const email = req.user.email.trim();
    if (!email) {
      throw httpError(403, "A verified email address is required to view your order history.");
    }

    const { authorExpression, authorsJoin } = await getBookAuthorSchema();
    const [rows] = await db.execute(
      `SELECT o.order_id AS orderId, o.status, o.total_amount AS totalAmount,
              oi.book_id AS bookId, oi.price AS unitPrice, oi.quantity,
              b.title, ${authorExpression} AS author, b.image
       FROM customers c
       INNER JOIN orders o ON o.customer_id = c.customer_id
       LEFT JOIN order_items oi ON oi.order_id = o.order_id
       LEFT JOIN books b ON b.book_id = oi.book_id
       ${authorsJoin}
       WHERE c.email = ?
       ORDER BY o.order_id DESC, oi.book_id ASC`,
      [email]
    );

    const ordersById = new Map();
    for (const row of rows) {
      const orderId = Number(row.orderId);
      let order = ordersById.get(orderId);
      if (!order) {
        order = {
          orderId,
          status: row.status,
          totalAmount: String(row.totalAmount),
          items: [],
        };
        ordersById.set(orderId, order);
      }

      if (row.bookId !== null) {
        order.items.push({
          bookId: Number(row.bookId),
          title: row.title || "Book no longer available",
          author: row.author || "",
          image: row.image || "",
          unitPrice: String(row.unitPrice),
          quantity: Number(row.quantity),
        });
      }
    }

    return res.json({ orders: Array.from(ordersById.values()) });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/orders", requireFirebaseUser(), async (req, res, next) => {
  let connection;
  try {
    const { items, shippingAddress } = validateOrderRequest(req.body);
    connection = await db.getConnection();
    await connection.beginTransaction();
    const customerId = await getOrCreateCustomer(connection, req.user, shippingAddress);

    const placeholders = items.map(() => "?").join(", ");
    const [books] = await connection.execute(
      `SELECT b.book_id, b.title, b.price, b.is_stock, b.quantity,
              i.stock_quantity
       FROM books b
       LEFT JOIN inventory i ON i.book_id = b.book_id
       WHERE b.book_id IN (${placeholders})
       FOR UPDATE`,
      items.map((item) => item.bookId)
    );
    if (books.length !== items.length) {
      throw httpError(409, "One or more books in your cart are no longer available.");
    }

    const booksById = new Map(books.map((book) => [Number(book.book_id), book]));
    let totalCents = 0;
    const orderItems = items.map(({ bookId, quantity }) => {
      const book = booksById.get(bookId);
      const bookQuantity = Number(book.quantity);
      const inventoryQuantity = book.stock_quantity === null
        ? bookQuantity
        : Number(book.stock_quantity);
      const availableQuantity = Math.min(bookQuantity, inventoryQuantity);
      const unitPriceCents = Math.round(Number(book.price) * 100);

      if (
        !Number.isSafeInteger(bookQuantity)
        || bookQuantity < 0
        || !Number.isSafeInteger(inventoryQuantity)
        || inventoryQuantity < 0
      ) {
        throw new Error(`Book ${bookId} has an invalid stock quantity.`);
      }
      if (Number(book.is_stock) !== 1 || availableQuantity < quantity) {
        throw httpError(
          409,
          `${book.title} has only ${Math.max(availableQuantity, 0)} ${availableQuantity === 1 ? "copy" : "copies"} available.`,
        );
      }
      if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 0) {
        throw new Error(`Book ${bookId} has an invalid price.`);
      }

      const lineTotalCents = unitPriceCents * quantity;
      totalCents += lineTotalCents;
      if (!Number.isSafeInteger(totalCents) || totalCents > 9999999999) {
        throw httpError(400, "The order total is too large.");
      }

      return {
        bookId,
        quantity,
        unitPrice: centsToAmount(unitPriceCents),
        remainingQuantity: availableQuantity - quantity,
      };
    });

    const {
      customerName,
      customerPhone,
      deliveryAddress,
      deliveryCity,
      deliveryPostalCode,
    } = shippingAddress;
    const [orderResult] = await connection.execute(
      `INSERT INTO orders (
         customer_id, status, total_amount, delivery_name, delivery_phone,
         delivery_address, delivery_city, delivery_postal_code
       ) VALUES (?, 'Pending', ?, ?, ?, ?, ?, ?)`,
      [
        customerId,
        centsToAmount(totalCents),
        customerName,
        customerPhone,
        deliveryAddress,
        deliveryCity,
        deliveryPostalCode,
      ]
    );

    const orderId = orderResult.insertId;
    const itemPlaceholders = orderItems.map(() => "(?, ?, ?, ?)").join(", ");
    const itemValues = orderItems.flatMap((item) => [
      orderId,
      item.bookId,
      item.unitPrice,
      item.quantity,
    ]);
    await connection.execute(
      `INSERT INTO order_items (
         order_id, book_id, price, quantity
       ) VALUES ${itemPlaceholders}`,
      itemValues
    );

    await connection.execute(
      `INSERT INTO payments (
         order_id, payment_method, payment_status, payment_date, amount
       ) VALUES (?, 'Cash on Delivery', 'Pending', NULL, ?)`,
      [orderId, centsToAmount(totalCents)]
    );

    for (const item of orderItems) {
      const [updateResult] = await connection.execute(
        `UPDATE books
         SET quantity = ?, is_stock = ?
         WHERE book_id = ? AND is_stock = 1`,
        [
          item.remainingQuantity,
          item.remainingQuantity > 0 ? 1 : 0,
          item.bookId,
        ]
      );
      if (updateResult.affectedRows !== 1) {
        throw httpError(409, "Stock changed while placing your order. Please review your cart and try again.");
      }
      const [inventoryUpdate] = await connection.execute(
        "UPDATE inventory SET stock_quantity = ? WHERE book_id = ?",
        [item.remainingQuantity, item.bookId]
      );
      if (inventoryUpdate.affectedRows === 0) {
        await connection.execute(
          "INSERT INTO inventory (book_id, stock_quantity) VALUES (?, ?)",
          [item.bookId, item.remainingQuantity]
        );
      }
    }

    await connection.commit();
    return res.status(201).json({
      orderId: Number(orderId),
      totalAmount: centsToAmount(totalCents),
      paymentMethod: "Cash on Delivery",
      status: "Pending",
    });
  } catch (error) {
    if (connection) await connection.rollback();
    return next(error);
  } finally {
    if (connection) connection.release();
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
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
    ? error.status
    : 500;
  return res.status(status).json({
    error: status === 500 ? "The server could not complete the request." : error.message,
  });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});