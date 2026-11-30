# ERD

The shared database as read on 2026-11-29 (26 tables), plus `about.product_name` from
migration 031. Leftovers no code uses are marked *unused*.

```mermaid
erDiagram
    sponsors ||--o{ users : "employs sponsor users"
    users ||--o{ driver_sponsors : "is a member (driver)"
    sponsors ||--o{ driver_sponsors : enrolls
    users ||--o{ sponsor_applications : "applies (driver)"
    sponsors ||--o{ sponsor_applications : receives
    users ||--o{ held_balances : "is owed (driver), no FK constraint live"
    sponsors ||--o{ held_balances : "holds, no FK constraint live"

    users ||--o{ point_transactions : "earns or loses (driver)"
    users ||--o{ point_transactions : "changed by"
    sponsors ||--o{ point_transactions : awards
    point_transactions ||--o| point_alerts : "alert dismissed"
    users ||--o| driver_alert_preferences : sets
    users ||--o{ sponsor_removal_alerts : "is told of removal"

    sponsors ||--o{ catalog_items : offers
    sponsors ||--o| sponsor_point_rates : "prices points"
    sponsors ||--o{ rules : publishes
    users ||--o{ purchases : "buys (driver)"
    sponsors ||--o{ purchases : "sells through"
    purchases ||--o| purchase_cancellations : "refunded by"
    sponsors ||--o{ sponsor_catalog : "unused, older catalog"
    products ||--o{ sponsor_catalog : "unused, older catalog"

    users ||--o{ setup_tokens : "is issued"
    users ||--o{ password_resets : "is issued"
    users ||--o{ email_changes : "confirms a new address"
    users ||--o{ password_history : "has used"
    users ||--o{ password_changes : "changed (before 024)"
    users ||--o{ login_unlocks : unlocks
    users ||--o{ audit_events : "acts or is the subject"
    sponsors ||--o{ audit_events : "is stamped on"

    users {
        int id PK
        varchar username UK
        varchar password_hash
        enum role "driver, sponsor, admin"
        enum status "active, disabled, revoked, deleted"
        varchar name
        varchar email
        varchar phone
        int sponsor_id FK "sponsor users only"
        datetime sessions_valid_from "ms precision"
        timestamp created_at
        int balance "unused, before per-sponsor balances"
    }
    sponsors {
        int id PK
        varchar name
        varchar contact_email UK
        varchar contact_phone
        varchar address
        enum status "active, inactive"
        enum balance_policy "forfeit, hold"
        timestamp created_at
    }
    driver_sponsors {
        int driver_id PK,FK
        int sponsor_id PK,FK
        int point_balance
        timestamp joined_at
    }
    sponsor_applications {
        int id PK
        int driver_id FK
        int sponsor_id FK
        varchar full_name
        varchar contact_email
        varchar reason
        enum status "pending, approved, rejected"
        varchar rejection_reason
        timestamp created_at
    }
    held_balances {
        int driver_id PK "FK in schema.sql, not on the live DB"
        int sponsor_id PK "FK in schema.sql, not on the live DB"
        int points
    }
    point_transactions {
        int id PK
        int driver_id FK
        int sponsor_id FK
        int changed_by_user_id FK
        int points_change
        varchar reason
        timestamp created_at
    }
    point_alerts {
        int transaction_id PK,FK
        timestamp dismissed_at
    }
    driver_alert_preferences {
        int driver_id PK,FK
        boolean point_alerts_enabled
    }
    sponsor_removal_alerts {
        int id PK
        int driver_id FK
        varchar sponsor_name
        timestamp created_at
        timestamp acknowledged_at
    }
    catalog_items {
        int id PK
        int sponsor_id FK
        int product_id "from the product API"
        varchar title
        varchar category
        varchar image_url
        decimal price_value
        int points_cost
        timestamp created_at
    }
    sponsor_point_rates {
        int sponsor_id PK,FK
        int points_per_dollar
    }
    rules {
        int id PK
        int sponsor_id FK
        varchar title
        varchar description
        int points
        timestamp created_at
    }
    purchases {
        int id PK
        int driver_id FK
        int sponsor_id FK
        varchar description
        int amount_cents
        int points_spent
        timestamp purchased_at
    }
    purchase_cancellations {
        int purchase_id PK,FK
        int refunded_points
        timestamp cancelled_at
    }
    setup_tokens {
        int id PK
        int user_id FK
        char token_hash UK "SHA-256"
        datetime expires_at
        datetime used_at
        timestamp created_at
    }
    password_resets {
        int id PK
        int user_id FK
        char token_hash UK "SHA-256"
        datetime expires_at
        datetime used_at
        timestamp created_at
    }
    email_changes {
        int id PK
        int user_id FK
        varchar new_email
        char token_hash UK "SHA-256"
        datetime expires_at
        datetime used_at
        timestamp created_at
    }
    password_history {
        int id PK
        int user_id FK
        varchar password_hash "bcrypt"
        timestamp created_at
    }
    password_changes {
        int id PK
        int user_id FK
        int changed_by_user_id FK
        varchar method
        timestamp changed_at
    }
    login_attempts {
        int id PK
        varchar username "no FK, may never have existed"
        boolean success
        varchar source_ip
        timestamp attempted_at
    }
    login_unlocks {
        int id PK
        varchar username
        int unlocked_by FK
        timestamp unlocked_at
    }
    audit_events {
        int id PK
        varchar event_type
        int actor_user_id FK
        int subject_user_id FK
        int sponsor_id FK
        varchar detail
        timestamp occurred_at
    }
    sessions {
        varchar session_id PK
        text data "JSON, holds the user id"
        datetime expires_at
        timestamp updated_at
    }
    products {
        int id PK "unused"
        varchar name
        text description
        enum provider_status "available, unavailable, removed"
    }
    sponsor_catalog {
        int sponsor_id PK,FK "unused"
        int product_id PK,FK
        timestamp added_at
    }
    about {
        int id PK
        varchar team_name
        varchar product_name "migration 031"
        varchar app_version
        date release_date
        text description
    }
```

## Notes

- **Audit log:** `login_attempts`, `point_transactions`, `login_unlocks` and `audit_events`
  together are the audit log. Triggers (migration 025) refuse `UPDATE` and `DELETE` on all four.
- **`password_changes`:** migration 024 copied its rows into `audit_events`, which every
  password change now writes. The table is still there but nothing writes to it.
- **Unlinked tables:** `login_attempts` has no foreign key on purpose, since it records usernames
  that don't exist. `sessions` and `about` stand alone.
- **`users.sponsor_id`:** the organization for a sponsor user. Drivers belong through
  `driver_sponsors`, with one balance per sponsor.
- **`users.name`, `users.email`:** added by `scripts/db-migrate.js` rather than a migration file.
- **Leftovers on the shared database:** `products`, `sponsor_catalog` and `users.balance` exist
  but no code uses them, and no schema or migration file creates them. Points live in
  `driver_sponsors.point_balance`, the catalog in `catalog_items`.
- **`held_balances`:** the live table has no foreign keys. `schema.sql` and migration 026 define
  two, but the table already existed when they were added, so they never applied.
- **`about.product_name`:** arrives when migration 031 runs (`npm run db:migrate`).
