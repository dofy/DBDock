CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL, email VARCHAR(80), region VARCHAR(10)
);
CREATE TABLE orders (
    id INTEGER PRIMARY KEY, buyer_ref INTEGER NOT NULL,
    status VARCHAR(12) NOT NULL, amount INTEGER NOT NULL, placed_on DATE NOT NULL, FOREIGN KEY (buyer_ref) REFERENCES customers(id)
);
CREATE TABLE order_lines (
    id INTEGER PRIMARY KEY, ticket_ref INTEGER NOT NULL, quantity INTEGER NOT NULL,
    FOREIGN KEY (ticket_ref) REFERENCES orders(id)
);
CREATE TABLE inbox_message (id INTEGER PRIMARY KEY);
CREATE TABLE sent_message (id INTEGER PRIMARY KEY);
CREATE TABLE message_archive (id INTEGER PRIMARY KEY);
CREATE TABLE visits (id INTEGER PRIMARY KEY, seen_on DATE NOT NULL);
CREATE VIEW paid_orders AS SELECT id, buyer_ref, amount FROM orders WHERE status = 'paid';
INSERT INTO customers VALUES
    (1,'Ada','a@example.test','east'), (2,'Bo','b@example.test','west'),
    (3,'Cy','a@example.test','east'), (4,'Di',NULL,'west'), (5,'Ev',NULL,'east');
INSERT INTO orders VALUES
    (10,1,'paid',100,'2025-01-01'), (11,1,'paid',30,'2025-01-31'),
    (12,2,'cancelled',999,'2025-01-15'), (13,3,'paid',130,'2025-02-01'),
    (14,2,'paid',0,'2024-12-31'), (15,3,'pending',10,'2025-02-02');
INSERT INTO order_lines VALUES (1,10,1), (2,10,2), (3,11,4), (4,13,3), (5,12,1);
INSERT INTO inbox_message VALUES (1),(2),(3);
INSERT INTO sent_message VALUES (1);
INSERT INTO visits VALUES (1,CURRENT_DATE),(2,'2000-01-01');
