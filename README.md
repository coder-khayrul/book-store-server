# Book Store API

## Run with XAMPP

1. Start Apache and MySQL in the XAMPP Control Panel.
2. Confirm the `online_book_store` database and its `books` table exist in phpMyAdmin.
3. For a fresh database, apply `migrations/001_orders.sql`.
4. If you already ran the earlier version of migration 001 that added
   `firebase_uid`, apply `migrations/002_use_customer_id.sql` once.
5. Apply `migrations/003_author_images.sql` to add optional author image URLs.
6. For a fresh database, apply `migrations/004_book_loves.sql` to add the
   `books.love_count` counter. Do not apply migrations 005 or 006.
   If your database already has the old `book_loves` table from the earlier
   migrations 004/005, apply `migrations/006_book_love_counter.sql` once to
   preserve those totals and remove that table instead.
7. Apply `migrations/007_categories.sql` once to create standalone categories
   and link existing books to their current category names.
8. Apply `migrations/008_paystation_payments.sql` once to store PayStation invoice
   and transaction references.
9. Set the MySQL credentials in `.env` if they differ from the defaults.
10. Configure Firebase Admin credentials as described below.
11. From this folder, run `npm install` once, then `npm run dev` (or `npm start`).
12. The API listens on `http://localhost:5000` by default.

The client uses `http://localhost:5000/api` by default. To change it, set
`VITE_API_URL` in the client's environment and restart the Vite dev server.
The API reads `author` directly when that column exists, and also supports the
normalized `author_id` plus `authors.author_name` layout.

## Firebase authentication

Order placement verifies the Firebase ID token sent by the client. Configure the
server with a service account from the same Firebase project as the client by
setting `GOOGLE_APPLICATION_CREDENTIALS` to the service-account JSON file path
and `FIREBASE_PROJECT_ID` to the Firebase project ID in the server's `.env`,
or use Application Default Credentials in a supported hosting environment.
`GOOGLE_APPLICATION_CREDENTIALS` must be a file path, not the JSON contents.
Keep the service-account file private and out of source control. Never put it in
the client `.env` or use a `VITE_` prefix for credentials.

## Admin access

Set `ADMIN_EMAILS` in the server `.env` to a comma-separated list of verified
Firebase account email addresses, for example `ADMIN_EMAILS=admin@example.com`.
Only those accounts can access `/admin` or the `/api/admin/*` management
endpoints. The server verifies each Firebase ID token and checks the allowlist;
the client-side dashboard link is not an authorization boundary. Restart the
server after changing the allowlist.

The admin dashboard can view customers and orders, update order/payment
statuses, manage book inventory, and add, edit, or delete books, categories, and
authors. Inventory quantity updates synchronize `books.quantity`,
`books.is_stock`, and `inventory.stock_quantity`. Categories are stored
independently of books, and a category cannot be deleted while books are
assigned to it. Deleting an author also deletes their books, reviews, and
matching order-item records; order totals and payment records remain. Standalone
books referenced by existing orders or reviews cannot be deleted.
The Analytics section counts only orders marked `Paid` toward revenue and
best-selling book totals, and charts paid sales over the last six months.

## Book endpoints

- `GET /api/books` returns all books ordered by newest ID.
- `GET /api/books/weekly-featured` returns the four books with the most loves
  by their `books.love_count`.
- Authenticated `POST` and `DELETE /api/books/:id/love` increment or decrement
  the counter; both require a Firebase ID token in the `Authorization: Bearer`
  header.
  The client tracks liked book IDs in browser storage to prevent duplicate
  likes in that browser; no customer identity is stored on the server.
- `GET /api/books/:id` returns one book, or a 404 response if it does not exist.
- `GET /api/categories` returns categories independently of whether they contain books.
- `GET /api/authors` returns author names, biographies, and optional image URLs.
- `GET /api/stats` returns live book, author, category, and customer counts.
- `PATCH /api/admin/inventory/:id` requires an authorized admin token and updates
  the book quantity and its matching inventory stock within a transaction.
- `GET /api/orders` requires a verified Firebase ID token and returns the signed-in
  customer's order history and purchased books.

## Checkout

- `POST /api/orders` requires a Firebase ID token in the `Authorization: Bearer`
  header and accepts the cart, delivery details, and `cash_on_delivery` or
  `paystation` payment method.
- The server calculates the total from current database prices, checks and reserves
  stock within a transaction, and stores orders in the existing `orders`,
  `order_items`, and `payments` tables.
- The server uses the verified Firebase email to find or create a customer, then
  stores the existing `customers.customer_id` in each order. Email verification
  is required for checkout.
- The migration adds delivery-address snapshots to `orders`; existing order
  records and relationships are retained.
- Stock changes are synchronized between `books.quantity` and
  `inventory.stock_quantity`.
- Checkout supports cash on delivery and PayStation hosted checkout. New orders
  start with `Pending` order and payment statuses.
- Configure `PAYSTATION_BASE_URL`, `PAYSTATION_MERCHANT_ID`,
  `PAYSTATION_PASSWORD`, `BACKEND_URL`, and `FRONTEND_URL` in the server `.env`.
  Keep the merchant password server-side. The PayStation callback verifies the
  invoice and amount with PayStation before marking an order paid. For
  asynchronous updates, configure the merchant IPN URL as
  `BACKEND_URL/api/paystation/ipn`; the backend verifies IPN invoices with the
  PayStation transaction-status API before updating an order.
- PayStation currently requires whole-taka order totals.
