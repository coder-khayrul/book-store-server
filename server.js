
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
const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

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
      authorColumn: "author",
      authorsJoin: "",
      authorBookMatch: "LOWER(TRIM(b.author)) = LOWER(TRIM(a.author_name))",
    };
  } else if (columnNames.has("author_id")) {
    bookAuthorSchema = {
      authorExpression: "a.author_name",
      authorColumn: "author_id",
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
            c.category_name AS category, b.price, b.is_stock, b.image, b.gallery_images,
            b.quantity, b.love_count
     FROM books b
     ${authorsJoin}
     LEFT JOIN categories c ON c.category_id = b.category_id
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

function isAdminUser(user) {
  return user?.email_verified === true
    && typeof user.email === "string"
    && adminEmails.has(user.email.trim().toLowerCase());
}

function requireAdminUser(req, res, next) {
  return requireFirebaseUser("Sign in before managing the store.")(req, res, (error) => {
    if (error) return next(error);
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ error: "Admin access is not enabled for this account." });
    }
    res.set("Cache-Control", "no-store");
    return next();
  });
}

function validateAdminBook(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Provide valid book details.");
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const categoryId = Number(body.categoryId);
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const image = typeof body.image === "string" ? body.image.trim() : "";
  const authorId = Number(body.authorId);
  const price = Number(body.price);
  const quantity = body.quantity;
  const galleryImages = body.galleryImages ?? [];

  if (!title || title.length > 255) {
    throw httpError(400, "Book title is required and must be at most 255 characters.");
  }
  if (!Number.isSafeInteger(authorId) || authorId < 1) {
    throw httpError(400, "Choose a valid author.");
  }
  if (!Number.isSafeInteger(categoryId) || categoryId < 1) {
    throw httpError(400, "Choose a valid book category.");
  }
  if (!Number.isFinite(price) || price <= 0 || price > 99999999.99) {
    throw httpError(400, "Book price must be greater than zero and within the supported range.");
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 2147483647) {
    throw httpError(400, "Stock quantity must be a non-negative whole number.");
  }
  if (description.length > 65535) {
    throw httpError(400, "Book description is too long.");
  }
  if (image.length > 500) {
    throw httpError(400, "The cover image URL must be at most 500 characters.");
  }
  if (
    !Array.isArray(galleryImages)
    || galleryImages.length > 20
    || galleryImages.some((galleryImage) => (
      typeof galleryImage !== "string" || galleryImage.trim().length > 500
    ))
  ) {
    throw httpError(400, "Provide up to 20 valid gallery image URLs.");
  }

  return {
    title,
    authorId,
    description,
    categoryId,
    price: price.toFixed(2),
    quantity,
    image,
    galleryImages: galleryImages.map((galleryImage) => galleryImage.trim()).filter(Boolean),
  };
}

async function getAdminBooks() {
  const schema = await getBookAuthorSchema();
  const { authorExpression, authorsJoin } = schema;
  const authorIdExpression = schema.authorColumn === "author_id"
    ? "b.author_id"
    : "(SELECT author_id FROM authors WHERE LOWER(TRIM(author_name)) = LOWER(TRIM(b.author)) LIMIT 1)";
  const [books] = await db.execute(
    `SELECT b.book_id, ${authorIdExpression} AS author_id, b.title,
            ${authorExpression} AS author, b.description,
            c.category_name AS category, b.category_id, b.price,
            b.is_stock, b.image, b.gallery_images, b.quantity, b.love_count
     FROM books b
     ${authorsJoin}
     LEFT JOIN categories c ON c.category_id = b.category_id
     ORDER BY b.book_id DESC`
  );

  return books.map((book) => ({
    ...book,
    book_id: Number(book.book_id),
    author_id: book.author_id === null ? null : Number(book.author_id),
    category_id: book.category_id === null ? null : Number(book.category_id),
    price: String(book.price),
    is_stock: Number(book.is_stock),
    quantity: Number(book.quantity),
    love_count: Number(book.love_count),
  }));
}

async function saveAdminBook(body, bookId = null) {
  const book = validateAdminBook(body);
  const schema = await getBookAuthorSchema();
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[author]] = await connection.execute(
      "SELECT author_id, author_name FROM authors WHERE author_id = ?",
      [book.authorId]
    );
    if (!author) throw httpError(400, "The selected author does not exist.");
    const [[category]] = await connection.execute(
      "SELECT category_id, category_name FROM categories WHERE category_id = ? FOR UPDATE",
      [book.categoryId]
    );
    if (!category) throw httpError(400, "The selected category does not exist.");

    if (bookId !== null) {
      const [existingBooks] = await connection.execute(
        "SELECT book_id FROM books WHERE book_id = ? FOR UPDATE",
        [bookId]
      );
      if (existingBooks.length === 0) throw httpError(404, "Book not found.");
    }

    const authorValue = schema.authorColumn === "author_id" ? book.authorId : author.author_name;
    const values = [
      book.title,
      authorValue,
      book.description,
      category.category_name,
      book.categoryId,
      book.price,
      book.quantity > 0 ? 1 : 0,
      book.image,
      JSON.stringify(book.galleryImages),
      book.quantity,
    ];
    let savedBookId = bookId;
    if (bookId === null) {
      const [result] = await connection.execute(
        `INSERT INTO books (
           title, ${schema.authorColumn}, description, category, category_id, price,
           is_stock, image, gallery_images, quantity
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        values
      );
      savedBookId = Number(result.insertId);
    } else {
      await connection.execute(
        `UPDATE books
         SET title = ?, ${schema.authorColumn} = ?, description = ?, category = ?,
             category_id = ?, price = ?, is_stock = ?, image = ?,
             gallery_images = ?, quantity = ?
         WHERE book_id = ?`,
        [...values, bookId]
      );
    }

    const [inventoryRows] = await connection.execute(
      "SELECT book_id FROM inventory WHERE book_id = ?",
      [savedBookId]
    );
    if (inventoryRows.length > 0) {
      await connection.execute(
        "UPDATE inventory SET stock_quantity = ? WHERE book_id = ?",
        [book.quantity, savedBookId]
      );
    } else {
      await connection.execute(
        "INSERT INTO inventory (book_id, stock_quantity) VALUES (?, ?)",
        [savedBookId, book.quantity]
      );
    }

    await connection.commit();
    return savedBookId;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function updateAdminInventory(bookId, body) {
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    throw httpError(400, "Book ID must be a positive integer.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Provide a valid stock quantity.");
  }

  const quantity = Number(body.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 2147483647) {
    throw httpError(400, "Stock quantity must be a non-negative whole number.");
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[book]] = await connection.execute(
      "SELECT book_id FROM books WHERE book_id = ? FOR UPDATE",
      [bookId]
    );
    if (!book) throw httpError(404, "Book not found.");

    const [[inventory]] = await connection.execute(
      "SELECT book_id FROM inventory WHERE book_id = ? FOR UPDATE",
      [bookId]
    );
    await connection.execute(
      "UPDATE books SET quantity = ?, is_stock = ? WHERE book_id = ?",
      [quantity, quantity > 0 ? 1 : 0, bookId]
    );
    if (inventory) {
      await connection.execute(
        "UPDATE inventory SET stock_quantity = ? WHERE book_id = ?",
        [quantity, bookId]
      );
    } else {
      await connection.execute(
        "INSERT INTO inventory (book_id, stock_quantity) VALUES (?, ?)",
        [bookId, quantity]
      );
    }

    await connection.commit();
    return { bookId, quantity };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function validateAdminAuthor(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Provide valid author details.");
  }

  const authorName = typeof body.authorName === "string" ? body.authorName.trim() : "";
  const biography = typeof body.biography === "string" ? body.biography.trim() : "";
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
  if (!authorName || authorName.length > 150) {
    throw httpError(400, "Author name is required and must be at most 150 characters.");
  }
  if (biography.length > 65535) {
    throw httpError(400, "Author biography is too long.");
  }
  if (imageUrl.length > 500) {
    throw httpError(400, "Author image URL must be at most 500 characters.");
  }

  return { authorName, biography, imageUrl };
}

async function saveAdminAuthor(body, authorId = null) {
  const author = validateAdminAuthor(body);
  const schema = await getBookAuthorSchema();
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    let existingAuthor = null;
    if (authorId !== null) {
      const [[row]] = await connection.execute(
        "SELECT author_id, author_name FROM authors WHERE author_id = ? FOR UPDATE",
        [authorId]
      );
      if (!row) throw httpError(404, "Author not found.");
      existingAuthor = row;
    }

    let savedAuthorId = authorId;
    if (authorId === null) {
      const [result] = await connection.execute(
        "INSERT INTO authors (author_name, biography, image_url) VALUES (?, ?, ?)",
        [author.authorName, author.biography, author.imageUrl]
      );
      savedAuthorId = Number(result.insertId);
    } else {
      if (schema.authorColumn === "author") {
        const [sameNameAuthors] = await connection.execute(
          "SELECT author_id FROM authors WHERE author_name = ? FOR UPDATE",
          [existingAuthor.author_name]
        );
        if (sameNameAuthors.length > 1) {
          throw httpError(409, "This author cannot be edited while duplicate author names exist.");
        }
        await connection.execute(
          "UPDATE books SET author = ? WHERE author = ?",
          [author.authorName, existingAuthor.author_name]
        );
      }
      await connection.execute(
        "UPDATE authors SET author_name = ?, biography = ?, image_url = ? WHERE author_id = ?",
        [author.authorName, author.biography, author.imageUrl, authorId]
      );
    }

    await connection.commit();
    return savedAuthorId;
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      throw httpError(409, "An author with this name already exists.");
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function deleteAdminAuthor(authorId) {
  if (!Number.isSafeInteger(authorId) || authorId < 1) {
    throw httpError(400, "Author ID must be a positive integer.");
  }

  const schema = await getBookAuthorSchema();
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[author]] = await connection.execute(
      "SELECT author_id, author_name FROM authors WHERE author_id = ? FOR UPDATE",
      [authorId]
    );
    if (!author) throw httpError(404, "Author not found.");

    if (schema.authorColumn === "author") {
      const [sameNameAuthors] = await connection.execute(
        "SELECT author_id FROM authors WHERE author_name = ? FOR UPDATE",
        [author.author_name]
      );
      if (sameNameAuthors.length > 1) {
        throw httpError(409, "This author cannot be deleted while duplicate author names exist.");
      }
    }

    const authorValue = schema.authorColumn === "author_id" ? authorId : author.author_name;
    const [books] = await connection.execute(
      `SELECT book_id FROM books WHERE ${schema.authorColumn} = ? ORDER BY book_id ASC FOR UPDATE`,
      [authorValue]
    );
    const deletedBookIds = books.map((book) => Number(book.book_id));
    let deletedOrderItemCount = 0;
    if (deletedBookIds.length > 0) {
      const placeholders = deletedBookIds.map(() => "?").join(", ");
      const [deletedItems] = await connection.execute(
        `DELETE FROM order_items WHERE book_id IN (${placeholders})`,
        deletedBookIds
      );
      deletedOrderItemCount = Number(deletedItems.affectedRows);
      await connection.execute(
        `DELETE FROM inventory WHERE book_id IN (${placeholders})`,
        deletedBookIds
      );
      await connection.execute(
        `DELETE FROM books WHERE book_id IN (${placeholders})`,
        deletedBookIds
      );
    }
    await connection.execute("DELETE FROM authors WHERE author_id = ?", [authorId]);
    await connection.commit();
    return { authorId, deletedBookIds, deletedOrderItemCount };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function validateAdminCategory(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Provide valid category details.");
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) {
    throw httpError(400, "Category name is required and must be at most 100 characters.");
  }
  return name;
}

async function getCategories() {
  const [categories] = await db.execute(
    `SELECT c.category_id AS categoryId, c.category_name AS name,
            COUNT(b.book_id) AS bookCount
     FROM categories c
     LEFT JOIN books b ON b.category_id = c.category_id
     GROUP BY c.category_id, c.category_name
     ORDER BY c.category_name ASC`
  );
  return categories.map((category) => ({
    ...category,
    categoryId: Number(category.categoryId),
    bookCount: Number(category.bookCount),
  }));
}

async function saveAdminCategory(body, categoryId = null) {
  const name = validateAdminCategory(body);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    if (categoryId !== null) {
      const [[existing]] = await connection.execute(
        "SELECT category_id FROM categories WHERE category_id = ? FOR UPDATE",
        [categoryId]
      );
      if (!existing) throw httpError(404, "Category not found.");
      await connection.execute(
        "UPDATE categories SET category_name = ? WHERE category_id = ?",
        [name, categoryId]
      );
      await connection.execute(
        "UPDATE books SET category = ? WHERE category_id = ?",
        [name, categoryId]
      );
      await connection.commit();
      return categoryId;
    }

    const [result] = await connection.execute(
      "INSERT INTO categories (category_name) VALUES (?)",
      [name]
    );
    await connection.commit();
    return Number(result.insertId);
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      throw httpError(409, "A category with this name already exists.");
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function deleteAdminCategory(categoryId) {
  if (!Number.isSafeInteger(categoryId) || categoryId < 1) {
    throw httpError(400, "Category ID must be a positive integer.");
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[category]] = await connection.execute(
      "SELECT category_id FROM categories WHERE category_id = ? FOR UPDATE",
      [categoryId]
    );
    if (!category) throw httpError(404, "Category not found.");

    const [[usage]] = await connection.execute(
      "SELECT COUNT(*) AS bookCount FROM books WHERE category_id = ?",
      [categoryId]
    );
    if (Number(usage.bookCount) > 0) {
      throw httpError(409, "Reassign all books in this category before deleting it.");
    }

    await connection.execute("DELETE FROM categories WHERE category_id = ?", [categoryId]);
    await connection.commit();
    return { categoryId };
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_ROW_IS_REFERENCED_2" || error.errno === 1451) {
      throw httpError(409, "Reassign all books in this category before deleting it.");
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function getAdminOrders() {
  const [rows] = await db.execute(
    `SELECT o.order_id AS orderId, o.order_date AS orderDate, o.status,
            o.total_amount AS totalAmount, c.first_name AS firstName,
            c.last_name AS lastName, c.email AS customerEmail,
            COALESCE(o.delivery_phone, c.phone) AS phone,
            COALESCE(o.delivery_name, CONCAT_WS(' ', c.first_name, c.last_name)) AS deliveryName,
            o.delivery_address AS deliveryAddress, o.delivery_city AS deliveryCity,
            o.delivery_postal_code AS deliveryPostalCode,
            p.payment_method AS paymentMethod, p.payment_status AS paymentStatus,
            p.payment_date AS paymentDate, oi.book_id AS bookId,
            oi.price AS unitPrice, oi.quantity, b.title, b.image
     FROM orders o
     INNER JOIN customers c ON c.customer_id = o.customer_id
     LEFT JOIN payments p ON p.order_id = o.order_id
     LEFT JOIN order_items oi ON oi.order_id = o.order_id
     LEFT JOIN books b ON b.book_id = oi.book_id
     ORDER BY o.order_id DESC, oi.item_id ASC`
  );
  const ordersById = new Map();

  for (const row of rows) {
    const orderId = Number(row.orderId);
    let order = ordersById.get(orderId);
    if (!order) {
      order = {
        orderId,
        orderDate: row.orderDate,
        status: row.status,
        totalAmount: String(row.totalAmount),
        firstName: row.firstName,
        lastName: row.lastName,
        customerEmail: row.customerEmail,
        phone: row.phone || "",
        deliveryName: row.deliveryName || "",
        deliveryAddress: row.deliveryAddress || "",
        deliveryCity: row.deliveryCity || "",
        deliveryPostalCode: row.deliveryPostalCode || "",
        paymentMethod: row.paymentMethod || "",
        paymentStatus: row.paymentStatus || "Pending",
        paymentDate: row.paymentDate,
        items: [],
      };
      ordersById.set(orderId, order);
    }

    if (row.bookId !== null) {
      order.items.push({
        bookId: Number(row.bookId),
        title: row.title || "Book no longer available",
        image: row.image || "",
        unitPrice: String(row.unitPrice),
        quantity: Number(row.quantity),
      });
    }
  }

  return Array.from(ordersById.values());
}

async function getAdminCustomers() {
  const [customers] = await db.execute(
    `SELECT c.customer_id AS customerId, c.first_name AS firstName,
            c.last_name AS lastName, c.email, c.phone, c.address,
            c.created_at AS createdAt,
            (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id) AS orderCount
     FROM customers c
     ORDER BY c.customer_id DESC`
  );

  return customers.map((customer) => ({
    customerId: Number(customer.customerId),
    name: [customer.firstName, customer.lastName].filter(Boolean).join(" "),
    email: customer.email,
    phone: customer.phone || "",
    address: customer.address || "",
    createdAt: customer.createdAt,
    orderCount: Number(customer.orderCount),
  }));
}

async function restoreOrderStock(connection, orderId) {
  const [items] = await connection.execute(
    `SELECT oi.book_id AS bookId, oi.quantity AS orderedQuantity,
            b.quantity AS bookQuantity, i.stock_quantity AS inventoryQuantity
     FROM order_items oi
     INNER JOIN books b ON b.book_id = oi.book_id
     LEFT JOIN inventory i ON i.book_id = b.book_id
     WHERE oi.order_id = ?
     ORDER BY oi.book_id ASC
     FOR UPDATE`,
    [orderId]
  );

  for (const item of items) {
    const bookQuantity = Number(item.bookQuantity);
    const inventoryQuantity = item.inventoryQuantity === null
      ? bookQuantity
      : Number(item.inventoryQuantity);
    const orderedQuantity = Number(item.orderedQuantity);
    if (
      !Number.isSafeInteger(bookQuantity)
      || bookQuantity < 0
      || !Number.isSafeInteger(inventoryQuantity)
      || inventoryQuantity < 0
      || !Number.isSafeInteger(orderedQuantity)
      || orderedQuantity < 1
    ) {
      throw new Error(`Order ${orderId} contains invalid stock quantities.`);
    }

    const restoredQuantity = Math.min(bookQuantity, inventoryQuantity) + orderedQuantity;
    if (restoredQuantity > 2147483647) {
      throw httpError(409, "Restoring this order would exceed the supported stock quantity.");
    }

    await connection.execute(
      "UPDATE books SET quantity = ?, is_stock = 1 WHERE book_id = ?",
      [restoredQuantity, item.bookId]
    );
    if (item.inventoryQuantity === null) {
      await connection.execute(
        "INSERT INTO inventory (book_id, stock_quantity) VALUES (?, ?)",
        [item.bookId, restoredQuantity]
      );
    } else {
      await connection.execute(
        "UPDATE inventory SET stock_quantity = ? WHERE book_id = ?",
        [restoredQuantity, item.bookId]
      );
    }
  }
}

async function updateAdminOrder(orderId, body) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) {
    throw httpError(400, "Order ID must be a positive integer.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Provide valid order updates.");
  }
  const orderStatuses = new Set(["Pending", "Processing", "Delivered", "Cancelled"]);
  const paymentStatuses = new Set(["Pending", "Paid", "Refunded"]);
  const updateOrderStatus = Object.prototype.hasOwnProperty.call(body, "status");
  const updatePaymentStatus = Object.prototype.hasOwnProperty.call(body, "paymentStatus");
  if (!updateOrderStatus && !updatePaymentStatus) {
    throw httpError(400, "Provide an order status or payment status to update.");
  }
  if (updateOrderStatus && !orderStatuses.has(body.status)) {
    throw httpError(400, "Choose a valid order status.");
  }
  if (updatePaymentStatus && !paymentStatuses.has(body.paymentStatus)) {
    throw httpError(400, "Choose a valid payment status.");
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [orders] = await connection.execute(
      "SELECT order_id, status FROM orders WHERE order_id = ? FOR UPDATE",
      [orderId]
    );
    if (orders.length === 0) throw httpError(404, "Order not found.");

    if (updateOrderStatus) {
      const currentStatus = orders[0].status;
      if (currentStatus === "Cancelled" && body.status !== "Cancelled") {
        throw httpError(409, "Cancelled orders cannot be reopened.");
      }
      if (currentStatus === "Delivered" && body.status === "Cancelled") {
        throw httpError(409, "Delivered orders cannot be cancelled.");
      }
      if (body.status === "Cancelled" && currentStatus !== "Cancelled") {
        await restoreOrderStock(connection, orderId);
      }
      await connection.execute("UPDATE orders SET status = ? WHERE order_id = ?", [
        body.status,
        orderId,
      ]);
    }
    if (updatePaymentStatus) {
      const [payments] = await connection.execute(
        "SELECT payment_id FROM payments WHERE order_id = ?",
        [orderId]
      );
      if (payments.length === 0) throw httpError(409, "This order has no payment record.");
      await connection.execute(
        `UPDATE payments
         SET payment_status = ?,
             payment_date = CASE
               WHEN ? = 'Paid' THEN COALESCE(payment_date, CURRENT_TIMESTAMP)
               WHEN ? = 'Pending' THEN NULL
               ELSE payment_date
             END
         WHERE order_id = ?`,
        [body.paymentStatus, body.paymentStatus, body.paymentStatus, orderId]
      );
    }

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function validateOrderRequest(body) {
  if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
    throw httpError(400, "Add at least one book to your cart before placing an order.");
  }
  if (!["cash_on_delivery", "paystation"].includes(body.paymentMethod)) {
    throw httpError(400, "Choose a valid payment method.");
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

  return { items, shippingAddress, paymentMethod: body.paymentMethod };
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

function getPayStationConfig() {
  const { PAYSTATION_BASE_URL, PAYSTATION_MERCHANT_ID, PAYSTATION_PASSWORD, BACKEND_URL, FRONTEND_URL } = process.env;
  if (!PAYSTATION_BASE_URL || !PAYSTATION_MERCHANT_ID || !PAYSTATION_PASSWORD || !BACKEND_URL || !FRONTEND_URL) {
    throw httpError(503, "PayStation is not configured on the server.");
  }

  let baseUrl;
  let backendUrl;
  let frontendUrl;
  try {
    baseUrl = new URL(PAYSTATION_BASE_URL);
    backendUrl = new URL(BACKEND_URL);
    frontendUrl = new URL(FRONTEND_URL);
  } catch {
    throw httpError(503, "PayStation URLs are invalid in the server configuration.");
  }
  if (baseUrl.protocol !== "https:"
    || !["http:", "https:"].includes(backendUrl.protocol)
    || !["http:", "https:"].includes(frontendUrl.protocol)) {
    throw httpError(503, "PayStation must use HTTPS; backend and frontend URLs must use HTTP or HTTPS.");
  }

  return {
    baseUrl,
    merchantId: PAYSTATION_MERCHANT_ID,
    password: PAYSTATION_PASSWORD,
    backendUrl,
    frontendUrl,
  };
}

async function payStationFetch(path, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    return await fetch(new URL(path, getPayStationConfig().baseUrl), {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw httpError(502, "PayStation did not respond in time.");
    }
    throw httpError(502, "Could not connect to PayStation.");
  } finally {
    clearTimeout(timeout);
  }
}

async function readPayStationResponse(response) {
  let result;
  try {
    result = JSON.parse(await response.text());
  } catch {
    throw httpError(502, "PayStation returned an invalid response.");
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw httpError(502, "PayStation returned an invalid response.");
  }
  if (!response.ok || String(result.status_code) !== "200") {
    throw httpError(502, "PayStation could not process the payment request.");
  }
  return result;
}

async function initiatePayStationPayment({ orderId, totalCents, shippingAddress, email, orderItems }) {
  const config = getPayStationConfig();
  const invoiceNumber = `${Date.now()}${String(orderId).padStart(8, "0")}`;
  const callbackUrl = new URL("/api/paystation/callback", config.backendUrl);
  callbackUrl.searchParams.set("orderId", String(orderId));
  const body = new URLSearchParams({
    merchantId: config.merchantId,
    password: config.password,
    invoice_number: invoiceNumber,
    currency: "BDT",
    payment_amount: String(totalCents / 100),
    pay_with_charge: "0",
    reference: `Book order ${orderId}`,
    cust_name: shippingAddress.customerName,
    cust_phone: shippingAddress.customerPhone,
    cust_email: email,
    cust_address: shippingAddress.deliveryAddress,
    callback_url: callbackUrl.toString(),
    checkout_items: JSON.stringify(orderItems.map(({ bookId, title, quantity }) => ({
      bookId,
      title,
      quantity,
    }))),
  });
  const response = await payStationFetch("/initiate-payment", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const result = await readPayStationResponse(response);
  if (result.status !== "success" || String(result.invoice_number) !== invoiceNumber) {
    throw httpError(502, "PayStation could not create the checkout session.");
  }

  let paymentUrl;
  try {
    paymentUrl = new URL(result.payment_url);
  } catch {
    throw httpError(502, "PayStation returned an invalid checkout URL.");
  }
  if (
    paymentUrl.protocol !== "https:"
    || (paymentUrl.hostname !== "paystation.com.bd" && !paymentUrl.hostname.endsWith(".paystation.com.bd"))
  ) {
    throw httpError(502, "PayStation returned an untrusted checkout URL.");
  }

  return { invoiceNumber, paymentUrl: paymentUrl.toString() };
}

async function getPayStationTransaction(invoiceNumber) {
  const config = getPayStationConfig();
  const response = await payStationFetch("/transaction-status", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      merchantId: config.merchantId,
    },
    body: new URLSearchParams({ invoice_number: invoiceNumber }),
  });
  const result = await readPayStationResponse(response);
  const transaction = result.data;
  if (
    result.status !== "success"
    || !transaction
    || String(transaction.invoice_number) !== invoiceNumber
  ) {
    throw httpError(502, "PayStation could not verify this transaction.");
  }

  const amount = Number(transaction.payment_amount);
  const amountCents = Math.round(amount * 100);
  if (!Number.isFinite(amount) || !Number.isSafeInteger(amountCents)) {
    throw httpError(502, "PayStation returned an invalid transaction amount.");
  }

  const status = String(transaction.trx_status).toLowerCase();
  if (!["success", "processing", "failed", "refund"].includes(status)) {
    throw httpError(502, "PayStation returned an unknown transaction status.");
  }
  return {
    status,
    amountCents,
    transactionId: typeof transaction.trx_id === "string" ? transaction.trx_id : "",
  };
}

async function settlePayStationTransaction(invoiceNumber) {
  const [payments] = await db.execute(
    `SELECT o.order_id AS orderId, o.status AS orderStatus,
            p.payment_status AS paymentStatus, p.amount
     FROM payments p
     INNER JOIN orders o ON o.order_id = p.order_id
     WHERE p.gateway_invoice_number = ?`,
    [invoiceNumber]
  );
  if (payments.length === 0) {
    throw httpError(404, "PayStation invoice was not found.");
  }

  const expectedAmountCents = Math.round(Number(payments[0].amount) * 100);
  const transaction = await getPayStationTransaction(invoiceNumber);
  if (!Number.isSafeInteger(expectedAmountCents) || transaction.amountCents !== expectedAmountCents) {
    throw httpError(409, "PayStation transaction amount does not match the order.");
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [lockedPayments] = await connection.execute(
      `SELECT o.order_id AS orderId, o.status AS orderStatus,
              p.payment_status AS paymentStatus
       FROM payments p
       INNER JOIN orders o ON o.order_id = p.order_id
       WHERE p.gateway_invoice_number = ?
       FOR UPDATE`,
      [invoiceNumber]
    );
    if (lockedPayments.length === 0) {
      throw httpError(404, "PayStation invoice was not found.");
    }

    const order = lockedPayments[0];
    if (transaction.status === "success") {
      await connection.execute(
        `UPDATE payments
         SET payment_status = 'Paid',
             payment_date = COALESCE(payment_date, CURRENT_TIMESTAMP),
             gateway_transaction_id = COALESCE(NULLIF(?, ''), gateway_transaction_id)
         WHERE gateway_invoice_number = ? AND payment_status <> 'Refunded'`,
        [transaction.transactionId, invoiceNumber]
      );
    } else if (transaction.status === "refund") {
      await connection.execute(
        `UPDATE payments
         SET payment_status = 'Refunded',
             gateway_transaction_id = COALESCE(NULLIF(?, ''), gateway_transaction_id)
         WHERE gateway_invoice_number = ?`,
        [transaction.transactionId, invoiceNumber]
      );
    } else if (
      transaction.status === "failed"
      && order.paymentStatus !== "Paid"
      && order.paymentStatus !== "Refunded"
      && order.orderStatus !== "Cancelled"
    ) {
      await restoreOrderStock(connection, Number(order.orderId));
      await connection.execute(
        "UPDATE orders SET status = 'Cancelled' WHERE order_id = ?",
        [order.orderId]
      );
    }

    await connection.commit();
    return {
      orderId: Number(order.orderId),
      status: transaction.status,
      totalAmount: centsToAmount(expectedAmountCents),
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function payStationReturnUrl(frontendUrl, result) {
  const returnUrl = new URL("/cart", frontendUrl);
  returnUrl.searchParams.set("payment", result.status);
  returnUrl.searchParams.set("orderId", String(result.orderId));
  returnUrl.searchParams.set("totalAmount", result.totalAmount);
  return returnUrl.toString();
}

app.get("/api/books", async (req, res, next) => {
  try {
    const { authorExpression, authorsJoin } = await getBookAuthorSchema();
    const [books] = await db.execute(
      `SELECT b.book_id, b.title, ${authorExpression} AS author, b.description,
              c.category_name AS category, b.price, b.is_stock, b.image, b.gallery_images,
              b.quantity, b.love_count
       FROM books b
       ${authorsJoin}
       LEFT JOIN categories c ON c.category_id = b.category_id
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
              c.category_name AS category, b.price, b.is_stock, b.image, b.gallery_images,
              b.quantity, b.love_count
       FROM books b
       ${authorsJoin}
       LEFT JOIN categories c ON c.category_id = b.category_id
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

app.get("/api/categories", async (req, res, next) => {
  try {
    return res.json(await getCategories());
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
         (SELECT COUNT(*) FROM categories) AS categoryCount,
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

app.get("/api/admin/access", requireFirebaseUser("Sign in to check admin access."), (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({ isAdmin: isAdminUser(req.user) });
});

app.get("/api/admin/books", requireAdminUser, async (req, res, next) => {
  try {
    return res.json({ books: await getAdminBooks() });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/admin/categories", requireAdminUser, async (req, res, next) => {
  try {
    return res.json({ categories: await getCategories() });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/admin/categories", requireAdminUser, async (req, res, next) => {
  try {
    const categoryId = await saveAdminCategory(req.body);
    return res.status(201).json({ categoryId });
  } catch (error) {
    return next(error);
  }
});

app.patch("/api/admin/categories/:id", requireAdminUser, async (req, res, next) => {
  const categoryId = Number(req.params.id);
  if (!Number.isSafeInteger(categoryId) || categoryId < 1) {
    return res.status(400).json({ error: "Category ID must be a positive integer." });
  }

  try {
    await saveAdminCategory(req.body, categoryId);
    return res.json({ categoryId });
  } catch (error) {
    return next(error);
  }
});

app.delete("/api/admin/categories/:id", requireAdminUser, async (req, res, next) => {
  try {
    return res.json(await deleteAdminCategory(Number(req.params.id)));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/admin/books", requireAdminUser, async (req, res, next) => {
  try {
    const bookId = await saveAdminBook(req.body);
    return res.status(201).json({ bookId });
  } catch (error) {
    return next(error);
  }
});

app.patch("/api/admin/books/:id", requireAdminUser, async (req, res, next) => {
  const bookId = Number(req.params.id);
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    return res.status(400).json({ error: "Book ID must be a positive integer." });
  }

  try {
    await saveAdminBook(req.body, bookId);
    return res.json({ bookId });
  } catch (error) {
    return next(error);
  }
});

app.patch("/api/admin/inventory/:id", requireAdminUser, async (req, res, next) => {
  const bookId = Number(req.params.id);
  try {
    return res.json(await updateAdminInventory(bookId, req.body));
  } catch (error) {
    return next(error);
  }
});

app.delete("/api/admin/books/:id", requireAdminUser, async (req, res, next) => {
  const bookId = Number(req.params.id);
  if (!Number.isSafeInteger(bookId) || bookId < 1) {
    return res.status(400).json({ error: "Book ID must be a positive integer." });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [books] = await connection.execute(
      "SELECT book_id FROM books WHERE book_id = ? FOR UPDATE",
      [bookId]
    );
    if (books.length === 0) throw httpError(404, "Book not found.");

    const [[orderItems]] = await connection.execute(
      "SELECT COUNT(*) AS itemCount FROM order_items WHERE book_id = ?",
      [bookId]
    );
    if (Number(orderItems.itemCount) > 0) {
      throw httpError(409, "Books in order history cannot be deleted.");
    }

    await connection.execute("DELETE FROM inventory WHERE book_id = ?", [bookId]);
    await connection.execute("DELETE FROM books WHERE book_id = ?", [bookId]);
    await connection.commit();
    return res.json({ bookId });
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_ROW_IS_REFERENCED_2" || error.errno === 1451) {
      return next(httpError(409, "Books referenced by existing records cannot be deleted."));
    }
    return next(error);
  } finally {
    connection.release();
  }
});

app.post("/api/admin/authors", requireAdminUser, async (req, res, next) => {
  try {
    const authorId = await saveAdminAuthor(req.body);
    return res.status(201).json({ authorId });
  } catch (error) {
    return next(error);
  }
});

app.patch("/api/admin/authors/:id", requireAdminUser, async (req, res, next) => {
  const authorId = Number(req.params.id);
  if (!Number.isSafeInteger(authorId) || authorId < 1) {
    return res.status(400).json({ error: "Author ID must be a positive integer." });
  }

  try {
    await saveAdminAuthor(req.body, authorId);
    return res.json({ authorId });
  } catch (error) {
    return next(error);
  }
});

app.delete("/api/admin/authors/:id", requireAdminUser, async (req, res, next) => {
  try {
    return res.json(await deleteAdminAuthor(Number(req.params.id)));
  } catch (error) {
    return next(error);
  }
});

app.get("/api/admin/orders", requireAdminUser, async (req, res, next) => {
  try {
    return res.json({ orders: await getAdminOrders() });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/admin/customers", requireAdminUser, async (req, res, next) => {
  try {
    return res.json({ customers: await getAdminCustomers() });
  } catch (error) {
    return next(error);
  }
});

app.patch("/api/admin/orders/:id", requireAdminUser, async (req, res, next) => {
  try {
    await updateAdminOrder(Number(req.params.id), req.body);
    return res.json({ orderId: Number(req.params.id) });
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

app.get("/api/paystation/callback", async (req, res, next) => {
  const orderId = Number(req.query.orderId);
  if (!Number.isSafeInteger(orderId) || orderId < 1) {
    return res.status(400).json({ error: "Order ID must be a positive integer." });
  }

  let config;
  let payments;
  try {
    config = getPayStationConfig();
    [payments] = await db.execute(
      "SELECT gateway_invoice_number FROM payments WHERE order_id = ? AND payment_method = 'PayStation'",
      [orderId]
    );
    if (payments.length === 0 || !payments[0].gateway_invoice_number) {
      throw httpError(404, "PayStation payment was not found for this order.");
    }
  } catch (error) {
    return next(error);
  }

  try {
    const result = await settlePayStationTransaction(payments[0].gateway_invoice_number);
    return res.redirect(303, payStationReturnUrl(config.frontendUrl, result));
  } catch (error) {
    console.error("PayStation callback verification failed:", error);
    return res.redirect(303, payStationReturnUrl(config.frontendUrl, {
      orderId,
      status: "processing",
      totalAmount: "",
    }));
  }
});

app.post("/api/paystation/ipn", async (req, res, next) => {
  const invoiceNumber = typeof req.body?.invoice_number === "string"
    ? req.body.invoice_number.trim()
    : "";
  if (!invoiceNumber) {
    return res.status(400).json({ error: "A PayStation invoice number is required." });
  }

  try {
    const result = await settlePayStationTransaction(invoiceNumber);
    return res.json({ status: "success", orderId: result.orderId });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/orders", requireFirebaseUser(), async (req, res, next) => {
  let connection;
  try {
    const { items, shippingAddress, paymentMethod } = validateOrderRequest(req.body);
    if (paymentMethod === "paystation") getPayStationConfig();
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

    let payStationPayment = null;
    if (paymentMethod === "paystation") {
      if (totalCents <= 0) {
        throw httpError(400, "PayStation requires a positive order total.");
      }
      if (totalCents % 100 !== 0) {
        throw httpError(400, "PayStation requires a whole-taka order total.");
      }
      payStationPayment = await initiatePayStationPayment({
        orderId,
        totalCents,
        shippingAddress,
        email: req.user.email,
        orderItems,
      });
    }

    await connection.execute(
      `INSERT INTO payments (
         order_id, payment_method, payment_status, payment_date, amount,
         gateway_invoice_number
       ) VALUES (?, ?, 'Pending', NULL, ?, ?)`,
      [
        orderId,
        paymentMethod === "paystation" ? "PayStation" : "Cash on Delivery",
        centsToAmount(totalCents),
        payStationPayment?.invoiceNumber || null,
      ]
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
      paymentMethod: paymentMethod === "paystation" ? "PayStation" : "Cash on Delivery",
      status: "Pending",
      ...(payStationPayment ? { paymentUrl: payStationPayment.paymentUrl } : {}),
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