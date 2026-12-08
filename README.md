# Book Store API

## Run with XAMPP

1. Start Apache and MySQL in the XAMPP Control Panel.
2. Confirm the `online_book_store` database and its `books` table exist in phpMyAdmin.
3. Copy `.env.example` to `.env` and set the MySQL credentials if they differ from the defaults.
4. From this folder, run `npm install` once, then `npm run dev` (or `npm start`).
5. The API listens on `http://localhost:5000` by default.

The client uses `http://localhost:5000/api` by default. To change it, set
`VITE_API_URL` in the client's environment and restart the Vite dev server.
The API reads `author` directly when that column exists, and also supports the
normalized `author_id` plus `authors.author_name` layout.

## Book endpoints

- `GET /api/books` returns all books ordered by newest ID.
- `GET /api/books/:id` returns one book, or a 404 response if it does not exist.
