-- STUDIO-KU Full-Stack PHP + MySQL Database Schema
-- Import file ini via phpMyAdmin atau MySQL CLI

CREATE TABLE IF NOT EXISTS `users` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(100) NOT NULL,
  `email` VARCHAR(160) NOT NULL,
  `google_id` VARCHAR(64) DEFAULT NULL,
  `password_hash` VARCHAR(255) NOT NULL,
  `role` ENUM('member','admin') NOT NULL DEFAULT 'member',
  `status` ENUM('active','suspended') NOT NULL DEFAULT 'active',
  `credits` INT NOT NULL DEFAULT 0,
  `bonus_credits` INT NOT NULL DEFAULT 0,
  `bonus_expires_at` DATETIME DEFAULT NULL,
  `plan_type` ENUM('free','basic','pro') NOT NULL DEFAULT 'free',
  `pro_expires_at` DATETIME DEFAULT NULL,
  `reg_ip` VARCHAR(64) DEFAULT NULL,
  `device_hash` VARCHAR(128) DEFAULT NULL,
  `referral_code` VARCHAR(32) DEFAULT NULL,
  `referred_by` INT UNSIGNED DEFAULT NULL,
  `avatar_path` VARCHAR(255) DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_users_email` (`email`),
  UNIQUE KEY `uq_users_refcode` (`referral_code`),
  KEY `idx_users_referred_by` (`referred_by`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `settings` (
  `setting_key` VARCHAR(64) NOT NULL,
  `setting_value` TEXT NOT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `promos` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(120) NOT NULL,
  `credits` INT NOT NULL,
  `bonus_credits` INT NOT NULL DEFAULT 0,
  `price_idr` INT NOT NULL,
  `discount_percent` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `discount_quota` INT UNSIGNED NOT NULL DEFAULT 0,
  `discount_used` INT UNSIGNED NOT NULL DEFAULT 0,
  `promo_label` VARCHAR(80) NOT NULL DEFAULT '',
  `badge` VARCHAR(60) NOT NULL DEFAULT '',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `topups` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED NOT NULL,
  `ref_code` VARCHAR(64) NOT NULL,
  `payment_id` VARCHAR(100) DEFAULT NULL,
  `promo_id` INT UNSIGNED DEFAULT NULL,
  `discount_applied` TINYINT(1) NOT NULL DEFAULT 0,
  `order_type` ENUM('credits','pro_upgrade') NOT NULL DEFAULT 'credits',
  `payment_method` VARCHAR(24) NOT NULL DEFAULT 'qris',
  `pay_usd` DECIMAL(10,2) DEFAULT NULL,
  `credits` INT NOT NULL,
  `requested_amount` INT NOT NULL,
  `pay_amount` INT NOT NULL DEFAULT 0,
  `qr_url` TEXT DEFAULT NULL,
  `checkout_url` TEXT DEFAULT NULL,
  `expiry_time` VARCHAR(64) DEFAULT NULL,
  `provider_trx_id` VARCHAR(128) DEFAULT NULL,
  `status` ENUM('pending','paid','cancelled','expired') NOT NULL DEFAULT 'pending',
  `paid_at` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_topups_ref` (`ref_code`),
  KEY `idx_topups_payment` (`payment_id`),
  KEY `idx_topups_provider_trx` (`provider_trx_id`),
  KEY `idx_topups_user` (`user_id`),
  CONSTRAINT `fk_topups_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `tunnels` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(100) NOT NULL,
  `url` VARCHAR(255) NOT NULL,
  `provider` ENUM('comfy_tunnel','runpod_serverless') NOT NULL DEFAULT 'comfy_tunnel',
  `api_key` VARCHAR(255) DEFAULT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `priority` INT NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `user_refs` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED NOT NULL,
  `filename` VARCHAR(160) NOT NULL,
  `gdrive_file_id` VARCHAR(128) DEFAULT NULL,
  `mime_type` VARCHAR(64) NOT NULL DEFAULT 'image/jpeg',
  `size_bytes` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_user_refs_filename` (`filename`),
  KEY `idx_user_refs_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `generations` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED NOT NULL,
  `prompt_id` VARCHAR(100) NOT NULL,
  `tunnel_id` INT UNSIGNED DEFAULT NULL,
  `prompt` TEXT NOT NULL,
  `resolution` VARCHAR(16) NOT NULL DEFAULT '480',
  `width` INT NOT NULL DEFAULT 480,
  `height` INT NOT NULL DEFAULT 896,
  `duration` FLOAT NOT NULL DEFAULT 10,
  `steps` INT NOT NULL DEFAULT 8,
  `seed` BIGINT NOT NULL DEFAULT 0,
  `credits_used` INT NOT NULL DEFAULT 0,
  `bonus_credits_used` INT NOT NULL DEFAULT 0,
  `queue_priority` TINYINT UNSIGNED NOT NULL DEFAULT 3,
  `ref_image_path` VARCHAR(255) DEFAULT NULL,
  `thumb_path` VARCHAR(255) DEFAULT NULL,
  `gdrive_file_id` VARCHAR(128) DEFAULT NULL,
  `gdrive_thumb_id` VARCHAR(128) DEFAULT NULL,
  `video_url` TEXT DEFAULT NULL,
  `share_token` VARCHAR(32) DEFAULT NULL,
  `is_gallery_template` TINYINT(1) NOT NULL DEFAULT 0,
  `gallery_title` VARCHAR(120) DEFAULT NULL,
  `gallery_published_at` DATETIME DEFAULT NULL,
  `gallery_uses` INT UNSIGNED NOT NULL DEFAULT 0,
  `grid_url` TEXT DEFAULT NULL,
  `status` ENUM('running','completed','failed','cancelled') NOT NULL DEFAULT 'running',
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_generations_prompt` (`prompt_id`),
  UNIQUE KEY `uq_generations_share` (`share_token`),
  KEY `idx_generations_user` (`user_id`),
  CONSTRAINT `fk_generations_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `credit_logs` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED NOT NULL,
  `change_amount` INT NOT NULL,
  `balance_after` INT NOT NULL,
  `type` ENUM('topup','generate','refund','admin_adjust') NOT NULL,
  `note` VARCHAR(255) NOT NULL DEFAULT '',
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_credit_logs_user` (`user_id`),
  CONSTRAINT `fk_credit_logs_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


CREATE TABLE IF NOT EXISTS `free_credit_claims` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED DEFAULT NULL,
  `ip_address` VARCHAR(64) NOT NULL,
  `forwarded_ip` VARCHAR(128) NOT NULL DEFAULT '',
  `device_hash` VARCHAR(128) NOT NULL,
  `cookie_token` VARCHAR(128) NOT NULL DEFAULT '',
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_fcc_ip` (`ip_address`),
  KEY `idx_fcc_fwd` (`forwarded_ip`),
  KEY `idx_fcc_dev` (`device_hash`),
  KEY `idx_fcc_cookie` (`cookie_token`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


CREATE TABLE IF NOT EXISTS `saved_prompts` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT UNSIGNED NOT NULL,
  `title` VARCHAR(120) NOT NULL,
  `prompt_text` TEXT NOT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_sp_user` (`user_id`),
  CONSTRAINT `fk_sp_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Default Settings (Tarif & Promo)
INSERT INTO `settings` (`setting_key`, `setting_value`) VALUES
  ('price_per_credit', '1500'),
  ('promo_active', '0'),
  ('promo_price_per_credit', '1200'),
  ('promo_label', 'Promo Spesial'),
  ('rate_480', '1'),
  ('rate_720', '2'),
  ('rate_1080', '4'),
  ('min_topup_credits', '10'),
  ('signup_free_credits', '3'),
  ('advanced_mode_fee', '0'),
('pro_monthly_price', '100000'),
('pro_bonus_credits', '15'),
('missions_enabled', '1'),
('basic_min_topup_credits', '100'),
('free_max_duration', '5'),
('basic_max_duration', '20'),
('pro_max_duration', '30'),
('enable_generate_global', '1'),
('enable_mode_video', '1'),
('enable_mode_image', '1'),
('enable_res_480', '1'),
('enable_res_720', '1'),
('enable_res_1080', '1'),
('enable_multi_ref', '1'),
('enable_noise_seed', '1'),
('enable_advanced_features', '1'),
('enable_public_share', '1'),
('auto_free_memory', '1'),
  ('referral_bonus_percent', '10'),
  ('midtrans_enabled', '0'),
  ('midtrans_mode', 'sandbox'),
  ('midtrans_server_key', ''),
  ('midtrans_client_key', ''),
('shopeepay_enabled', '0'),
('shopeepay_base_url', ''),
('shopeepay_api_key', ''),
('shopeepay_token', ''),
('tg_notify_enabled', '0'),
('tg_bot_token', ''),
('tg_admin_chat_id', ''),
  ('enable_google_auth', '1'),
  ('google_client_id', ''),
  ('google_client_secret', ''),
  ('google_redirect_uri', ''),
  ('gdrive_enabled', '0'),
  ('gdrive_folder_id', ''),
  ('gdrive_client_id', ''),
  ('gdrive_client_secret', ''),
  ('gdrive_refresh_token', ''),
  ('gdrive_delete_local', '0'),
  ('gdrive_account_email', ''),
  ('ads_enabled', '0'),
  ('ads_popup_enabled', '1'),
  ('ads_popup_title', 'Sponsor / Promo Spesial'),
  ('ads_popup_image', ''),
  ('ads_popup_html', ''),
  ('ads_popup_url', ''),
  ('ads_popup_delay_sec', '5'),
  ('ads_popup_cooldown_min', '15'),
  ('ads_redirect_enabled', '0'),
  ('ads_redirect_url', ''),
  ('ads_redirect_trigger', 'click'),
  ('ads_redirect_cooldown_min', '10'),
  ('ads_banner_top_enabled', '0'),
  ('ads_banner_top_html', ''),
  ('ads_banner_bottom_enabled', '0'),
  ('ads_banner_bottom_html', ''),
  ('ads_custom_script_enabled', '0'),
  ('ads_custom_script_code', '')
ON DUPLICATE KEY UPDATE `setting_key` = VALUES(`setting_key`);

-- Default Paket Top-Up Promo
INSERT INTO `promos` (`name`, `credits`, `bonus_credits`, `price_idr`, `badge`, `is_active`, `sort_order`) VALUES
  ('Starter 20 Credit', 20, 0, 30000, 'Populer', 1, 1),
  ('Creator 50 Credit', 50, 5, 70000, 'Hemat +5 Bonus', 1, 2),
  ('Pro 100 Credit', 100, 15, 135000, 'Best Value', 1, 3);

-- Default ComfyUI Tunnel Worker
INSERT INTO `tunnels` (`name`, `url`, `is_active`, `priority`) VALUES
  ('Worker #1', 'https://wolfgg.online', 1, 1);


CREATE TABLE IF NOT EXISTS `missions` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `code` VARCHAR(64) NOT NULL,
  `title` VARCHAR(140) NOT NULL,
  `description` TEXT NOT NULL,
  `reward_credits` INT NOT NULL DEFAULT 1,
  `target_credits` INT NOT NULL DEFAULT 0,
  `mission_type` ENUM('daily_checkin','action_generate','action_share','action_referral','action_topup','external_link','manual_proof') NOT NULL DEFAULT 'external_link',
  `target_url` VARCHAR(255) DEFAULT NULL,
  `cooldown_hours` INT NOT NULL DEFAULT 0,
  `require_approval` TINYINT(1) NOT NULL DEFAULT 0,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_missions_code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `missions` (`code`, `title`, `description`, `reward_credits`, `target_credits`, `mission_type`, `target_url`, `cooldown_hours`, `require_approval`, `is_active`, `sort_order`) VALUES
  ('daily_checkin',  'Check-In Harian',           'Masuk setiap hari dan klaim credit gratis harian (1× per hari per perangkat & IP).', 1,   0,    'daily_checkin',   NULL, 24, 0, 1, 1),
  ('first_generate', 'Buat Video Pertama',        'Selesaikan minimal 1 kali generate video di Studio untuk membuka hadiah ini.',        2,   0,    'action_generate', NULL, 0,  0, 1, 2),
  ('share_video',    'Bagikan Video ke Publik',   'Buat link bagikan publik pada salah satu video hasil render Anda.',                   2,   0,    'action_share',    NULL, 0,  0, 1, 3),
  ('invite_friend',  'Undang 1 Teman Aktif',      'Ajak minimal 1 teman mendaftar melalui link referral username Anda.',                 3,   0,    'action_referral', NULL, 0,  0, 1, 4),
  ('topup_20',       'Quest Top-Up 20 Credit',    'Capai total top-up minimal 20 Credit untuk klaim bonus 10% (+2 Credit permanen).',    2,   20,   'action_topup',    NULL, 0,  0, 1, 10),
  ('topup_50',       'Quest Top-Up 50 Credit',    'Capai total top-up minimal 50 Credit untuk klaim bonus 10% (+5 Credit permanen).',    5,   50,   'action_topup',    NULL, 0,  0, 1, 11),
  ('topup_100',      'Quest Top-Up 100 Credit',   'Capai total top-up minimal 100 Credit untuk klaim bonus 10% (+10 Credit permanen).',  10,  100,  'action_topup',    NULL, 0,  0, 1, 12),
  ('topup_200',      'Quest Top-Up 200 Credit',   'Capai total top-up minimal 200 Credit untuk klaim bonus 10% (+20 Credit permanen).',  20,  200,  'action_topup',    NULL, 0,  0, 1, 13),
  ('topup_500',      'Quest Top-Up 500 Credit',   'Capai total top-up minimal 500 Credit untuk klaim bonus 10% (+50 Credit permanen).',  50,  500,  'action_topup',    NULL, 0,  0, 1, 14),
  ('topup_1000',     'Quest Top-Up 1.000 Credit', 'Capai total top-up minimal 1.000 Credit untuk klaim bonus 10% (+100 Credit permanen).', 100, 1000, 'action_topup',   NULL, 0,  0, 1, 15);

CREATE TABLE IF NOT EXISTS `mission_claims` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `mission_id` INT UNSIGNED NOT NULL,
  `user_id` INT UNSIGNED NOT NULL,
  `claim_period` VARCHAR(32) NOT NULL DEFAULT 'once',
  `status` ENUM('approved','pending','rejected') NOT NULL DEFAULT 'approved',
  `proof_text` VARCHAR(255) DEFAULT NULL,
  `reward_credits` INT NOT NULL DEFAULT 0,
  `ip_address` VARCHAR(64) NOT NULL DEFAULT '',
  `device_hash` VARCHAR(128) NOT NULL DEFAULT '',
  `cookie_token` VARCHAR(128) NOT NULL DEFAULT '',
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_mc_user_period` (`mission_id`, `user_id`, `claim_period`),
  KEY `idx_mc_ip` (`mission_id`, `claim_period`, `ip_address`),
  KEY `idx_mc_dev` (`mission_id`, `claim_period`, `device_hash`),
  KEY `idx_mc_user` (`user_id`),
  CONSTRAINT `fk_mc_mission` FOREIGN KEY (`mission_id`) REFERENCES `missions` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_mc_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `prompt_examples` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(120) NOT NULL,
  `category` VARCHAR(60) NOT NULL DEFAULT 'Umum',
  `prompt_text` TEXT NOT NULL,
  `sort_order` INT NOT NULL DEFAULT 0,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_by` INT UNSIGNED DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pe_active_sort` (`is_active`, `sort_order`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `member_messages` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `sender_id` INT UNSIGNED NOT NULL,
  `receiver_id` INT UNSIGNED DEFAULT NULL,
  `message` TEXT NOT NULL,
  `is_read` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_mm_room` (`receiver_id`, `id`),
  KEY `idx_mm_dm` (`sender_id`, `receiver_id`, `id`),
  KEY `idx_mm_unread` (`receiver_id`, `is_read`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

