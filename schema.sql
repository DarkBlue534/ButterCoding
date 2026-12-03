-- 游戏库管理平台 · SQLite 建表脚本
-- 约定：路径一律存「相对库根」的相对路径，绝对路径仅在 library_root 里出现一次。
-- 版本：v0.6 需求对应

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ============ 库根 ============
CREATE TABLE IF NOT EXISTS library_root (
  id            INTEGER PRIMARY KEY,
  label         TEXT    NOT NULL,
  path          TEXT    NOT NULL UNIQUE,          -- 例 X:\Games
  mode          TEXT    NOT NULL DEFAULT 'absolute' CHECK (mode IN ('absolute','relative')),
  catalog_id    TEXT,                              -- 库信息随盘走：稳定库标识
  scan_enabled  INTEGER NOT NULL DEFAULT 1,
  is_default    INTEGER NOT NULL DEFAULT 0,
  online        INTEGER NOT NULL DEFAULT 1,       -- 运行期状态：移动硬盘没插时置 0
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============ 翻译状态选项（可编辑的选项集） ============
CREATE TABLE IF NOT EXISTS ts_option (
  id          INTEGER PRIMARY KEY,
  label       TEXT    NOT NULL UNIQUE,            -- 生肉 / AI汉化 / 汉化 / 官中 …
  sort        INTEGER NOT NULL DEFAULT 100,
  visible     INTEGER NOT NULL DEFAULT 1,
  is_builtin  INTEGER NOT NULL DEFAULT 0,
  color       TEXT
);

-- ============ 作品（一款游戏） ============
CREATE TABLE IF NOT EXISTS work (
  id           INTEGER PRIMARY KEY,
  rj_code      TEXT,                              -- RJ01590123，可空
  display_name TEXT    NOT NULL,                  -- 界面上显示的简体中文名
  title_jp     TEXT,                              -- 日文原名
  title_cn_raw TEXT,                              -- DLsite 抓到的原始中文名（未简体化前）
  alias        TEXT,                              -- 别名/其他译名，分隔符自定
  description  TEXT,                              -- 简介（DLsite/VNDB 等）
  description_source TEXT,
  circle       TEXT,                              -- 社团
  release_date TEXT,
  cover_path   TEXT,                              -- 相对库根：_封面\<id>.jpg
  cover_source TEXT    NOT NULL DEFAULT 'none' CHECK (cover_source IN ('dlsite','custom','none')),
  cover_origin TEXT,                              -- 封面实际来源：dlsite / vndb / manual / none
  locked       INTEGER NOT NULL DEFAULT 0,        -- 1 = 人工锁定，抓取不覆盖
  note         TEXT,
  portable_id  TEXT,                               -- 跨设备/跨库稳定 ID（允许 NULL）
  merged_into_id INTEGER,                           -- 软合并目标 work；NULL = 未合并
  content_type TEXT,                                -- 人工预处理：RPG / ADV / ACT / SLG / OTHER
  favorite     INTEGER NOT NULL DEFAULT 0,
  rating       INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  manual_order INTEGER NOT NULL DEFAULT 0,
  series_id    INTEGER,
  chapter_no   INTEGER,
  chapter_label TEXT,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  manual_cover_name  TEXT,                       -- 封面/列表显示名覆盖；NULL = 跟随默认名
  manual_detail_name TEXT,                       -- 详情标题覆盖；NULL = 跟随默认名
  metadata_hidden    INTEGER NOT NULL DEFAULT 0, -- 游戏资料中心：移入回收站
  metadata_postponed INTEGER NOT NULL DEFAULT 0, -- 游戏资料中心：暂不处理
  metadata_hidden_at TEXT,
  metadata_postponed_at TEXT,
  import_batch_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_work_rj   ON work(rj_code) WHERE rj_code IS NOT NULL;

-- 键值状态（资料中心「上次审核之后」等）
CREATE TABLE IF NOT EXISTS app_state (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- 仅保存自建收藏夹；「默认收藏夹」由 work.favorite 派生。
CREATE TABLE IF NOT EXISTS favorite_folder (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
       CHECK (length(name) BETWEEN 1 AND 40 AND name <> '默认收藏夹')
);
CREATE TABLE IF NOT EXISTS favorite_folder_work (
  folder_id INTEGER NOT NULL REFERENCES favorite_folder(id) ON DELETE CASCADE,
  work_id   INTEGER NOT NULL REFERENCES work(id) ON DELETE CASCADE,
  PRIMARY KEY (folder_id, work_id)
);
CREATE INDEX IF NOT EXISTS ix_favorite_folder_work_work ON favorite_folder_work(work_id);

-- 健康检查问题的人工忽略记录
CREATE TABLE IF NOT EXISTS health_ignore (
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  code       TEXT    NOT NULL,
  note       TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (release_id, code)
);
CREATE TABLE IF NOT EXISTS dlsite_match_confirmation (
  work_id      INTEGER PRIMARY KEY REFERENCES work(id) ON DELETE CASCADE,
  rj_code      TEXT    NOT NULL,
  source       TEXT,
  confirmed_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 批量 DLsite 自动匹配工作台的人工处理状态（应用/跳过）。
CREATE TABLE IF NOT EXISTS dlsite_match_decision (
  work_id    INTEGER PRIMARY KEY REFERENCES work(id) ON DELETE CASCADE,
  status     TEXT    NOT NULL CHECK (status IN ('applied','skipped')),
  rj_code    TEXT,
  note       TEXT,
  updated_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX        IF NOT EXISTS ix_work_name ON work(display_name);
CREATE INDEX        IF NOT EXISTS ix_work_jp   ON work(title_jp);

-- 系列：章节拆分型作品；子作品仍是独立 work，保留各自的启动/存档/翻译。
CREATE TABLE IF NOT EXISTS series (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  title_jp   TEXT,
  note       TEXT,
  auto_created INTEGER NOT NULL DEFAULT 0,
  confirmed  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 合集：用户任意书架；作品和系列均可加入，且一项可加入多个合集。
CREATE TABLE IF NOT EXISTS collection (
  id          INTEGER PRIMARY KEY,
  name        TEXT    NOT NULL UNIQUE,
  description TEXT,
  auto_created INTEGER NOT NULL DEFAULT 0,
  confirmed   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS collection_work (
  collection_id INTEGER NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
  work_id       INTEGER NOT NULL REFERENCES work(id) ON DELETE CASCADE,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, work_id)
);
CREATE TABLE IF NOT EXISTS collection_series (
  collection_id INTEGER NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
  series_id     INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, series_id)
);

-- 归档预处理草稿：下载/解压前先记录类型和已选元数据。
CREATE TABLE IF NOT EXISTS archive_draft (
  id                INTEGER PRIMARY KEY,
  title             TEXT    NOT NULL,
  local_path        TEXT,
  source_url        TEXT,
  content_type      TEXT,
  status            TEXT    NOT NULL DEFAULT 'draft',
  selected_source   TEXT,
  selected_metadata TEXT,
  cover_url         TEXT,
  note              TEXT,
  work_id           INTEGER REFERENCES work(id) ON DELETE SET NULL,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============ 版本（同作品的不同副本） ============
CREATE TABLE IF NOT EXISTS release (
  id                     INTEGER PRIMARY KEY,
  work_id                INTEGER NOT NULL REFERENCES work(id) ON DELETE CASCADE,
  library_root_id        INTEGER NOT NULL REFERENCES library_root(id),
  portable_id            TEXT,                    -- 跨设备/跨库稳定 ID（允许 NULL）
  rel_path               TEXT    NOT NULL,        -- 相对库根的游戏目录名，例 RJ01590123_人妻セリアの堕落と背徳
  category               TEXT,                    -- Translated / RPG_C / Unity / ACT / GAL
  engine                 TEXT,                    -- rpgmaker_mz / nwjs / unity / kirikiri / renpy / wolf / unknown
  size_bytes             INTEGER,
  exe_rel                TEXT,                    -- 相对 rel_path 的启动 exe
  launch_args            TEXT,                    -- 自定义启动参数（可选）
  launch_workdir_rel     TEXT,                    -- 自定义工作目录（相对版本目录，可选）
  translation_status_id  INTEGER REFERENCES ts_option(id),  -- NULL = 未标注
  has_patch              INTEGER NOT NULL DEFAULT 0,
  has_fullsave           INTEGER NOT NULL DEFAULT 0,
  platform               TEXT    NOT NULL DEFAULT 'pc',
  status                 TEXT    NOT NULL DEFAULT 'unplayed'
                         CHECK (status IN ('unplayed','playing','cleared','dropped','fav','tidy')),
  created_at             TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at             TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (library_root_id, rel_path)
);
CREATE INDEX IF NOT EXISTS ix_release_work   ON release(work_id);
CREATE INDEX IF NOT EXISTS ix_release_status ON release(status);
CREATE INDEX IF NOT EXISTS ix_release_ts     ON release(translation_status_id);

-- Durable review inbox, written only by semantic admissions (not restore or migration).
CREATE TABLE IF NOT EXISTS import_metadata_review (
  release_id INTEGER PRIMARY KEY REFERENCES release(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL,
  admission_key TEXT NOT NULL DEFAULT (lower(hex(randomblob(24)))),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','searching','ready','no-match','no-title','error','applied','dismissed')),
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  search_key TEXT,
  result_json TEXT,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS ix_import_metadata_review_status ON import_metadata_review(status,release_id);
-- An optional public search hint for this admission, never a work title or an external binding.
CREATE TABLE IF NOT EXISTS import_metadata_source_post (
  release_id INTEGER PRIMARY KEY REFERENCES import_metadata_review(release_id) ON DELETE CASCADE,
  search_title TEXT NOT NULL CHECK (length(search_title) BETWEEN 2 AND 200)
);

-- ============ 人工版本归组（只记录当前归组，保留原作品以便撤销） ============
CREATE TABLE IF NOT EXISTS review_release_group (
  release_id     INTEGER PRIMARY KEY REFERENCES release(id) ON DELETE CASCADE,
  group_id       TEXT NOT NULL UNIQUE,
  source_work_id INTEGER NOT NULL UNIQUE REFERENCES work(id) ON DELETE RESTRICT,
  target_work_id INTEGER NOT NULL REFERENCES work(id),
  CHECK (source_work_id <> target_work_id)
);
CREATE INDEX IF NOT EXISTS ix_review_release_group_target ON review_release_group(target_work_id);

-- ============ 启动配置 ============
CREATE TABLE IF NOT EXISTS install (
  id           INTEGER PRIMARY KEY,
  release_id   INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  exe_rel      TEXT,
  ascii_path   TEXT,                              -- 为纯英文路径建的 junction 目标
  launch_args  TEXT,
  locale       TEXT,                              -- ja-JP / 空
  loader_kind  TEXT,                              -- mtool / none
  UNIQUE (release_id)
);

-- 用户确认过的启动方式；入口相对于版本目录，独立于自动识别和翻译偏好。
CREATE TABLE IF NOT EXISTS launch_preference (
  release_id   INTEGER PRIMARY KEY REFERENCES release(id) ON DELETE CASCADE,
  method       TEXT    NOT NULL CHECK (method IN ('mtool','manual')),
  launcher_rel TEXT    NOT NULL CHECK (length(launcher_rel) > 0)
);

-- ============ 翻译资源（只登记，不做翻译） ============
CREATE TABLE IF NOT EXISTS translation (
  id         INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL CHECK (kind IN ('json','loader','mtool_dir','other')),
  rel_path   TEXT    NOT NULL,
  note       TEXT
);

-- 启动时的翻译加载偏好：auto=按检测自动选择，off=不加载，manual=用户指定资源/入口。
CREATE TABLE IF NOT EXISTS translation_preference (
  release_id     INTEGER PRIMARY KEY REFERENCES release(id) ON DELETE CASCADE,
  mode           TEXT    NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto','off','manual')),
  translation_id INTEGER REFERENCES translation(id) ON DELETE SET NULL,
  launcher_rel   TEXT,
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============ 存档位置 / 备份 ============
CREATE TABLE IF NOT EXISTS save_location (
  id          INTEGER PRIMARY KEY,
  release_id  INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL CHECK (kind IN ('in_game','localLow','roaming','docs','custom')),
  path        TEXT    NOT NULL,                   -- 支持环境变量：%USERPROFILE%\AppData\LocalLow\...
  detected_by TEXT,                               -- engine_rule / manual
  UNIQUE (release_id, kind, path)
);

CREATE TABLE IF NOT EXISTS save_snapshot (
  id               INTEGER PRIMARY KEY,
  release_id       INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  save_location_id INTEGER NOT NULL REFERENCES save_location(id) ON DELETE CASCADE,
  root_path        TEXT    NOT NULL,              -- 相对库根：_存档仓库\<work_id>\<时间戳>\
  size_bytes       INTEGER,
  hash             TEXT,                          -- 目录树清单哈希
  created_at       TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_snapshot_release ON save_snapshot(release_id);

-- ============ 资源（封面 / 全CG存档 / 说明书） ============
CREATE TABLE IF NOT EXISTS asset (
  id         INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL CHECK (kind IN ('cover','save','cg','manual','other')),
  rel_path   TEXT    NOT NULL,
  hash       TEXT
);

-- ============ 游玩记录 ============
CREATE TABLE IF NOT EXISTS play_session (
  id         INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  start_at   TEXT    NOT NULL,
  end_at     TEXT,
  seconds    INTEGER,
  crash      INTEGER NOT NULL DEFAULT 0          -- 1 = 进程异常结束（时长仍然累计）
);
CREATE INDEX IF NOT EXISTS ix_session_release ON play_session(release_id, start_at);

-- ============ 元数据缓存 ============
CREATE TABLE IF NOT EXISTS meta_cache (
  rj_code    TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'dlsite',
  raw_json   TEXT,
  fetched_at TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (rj_code, source)
);

-- ============ 扫描候选（复核面板暂存，确认后才进 release） ============
CREATE TABLE IF NOT EXISTS scan_candidate (
  id          INTEGER PRIMARY KEY,
  library_root_id INTEGER REFERENCES library_root(id),
  rel_path    TEXT    NOT NULL,
  detected_engine TEXT,
  rj_code     TEXT,
  guess_name  TEXT,
  size_bytes  INTEGER,
  confidence  REAL,                              -- 0~1
  ts_suggest  TEXT,                              -- TS-5 的建议值
  ts_suggest_why TEXT,
  state       TEXT    NOT NULL DEFAULT 'pending'
              CHECK (state IN ('pending','accepted','skipped','merged')),
  batch_id    TEXT,
  UNIQUE (library_root_id, rel_path, batch_id)
);

-- ============ 编辑历史（撤销用） ============
CREATE TABLE IF NOT EXISTS edit_history (
  id         INTEGER PRIMARY KEY,
  target     TEXT    NOT NULL CHECK (target IN ('work','release','ts_option')),
  target_id  INTEGER NOT NULL,
  field      TEXT    NOT NULL,
  old_value  TEXT,
  new_value  TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 字段时间戳（毫秒）：供设备同步判断“谁更晚”。旧库由 openLibrary 幂等创建。
CREATE TABLE IF NOT EXISTS work_field_time (
  work_id       INTEGER NOT NULL REFERENCES work(id) ON DELETE CASCADE,
  field         TEXT    NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (work_id, field)
);
CREATE TRIGGER IF NOT EXISTS trg_edit_history_work_field_time
AFTER INSERT ON edit_history
WHEN NEW.target = 'work'
BEGIN
  INSERT INTO work_field_time(work_id, field, updated_at_ms)
  VALUES (NEW.target_id, NEW.field, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  ON CONFLICT(work_id, field) DO UPDATE SET updated_at_ms = excluded.updated_at_ms;
END;
-- ============ 迁移日志（改名 / 平铺 / 修 gljson） ============
CREATE TABLE IF NOT EXISTS migration_log (
  id         INTEGER PRIMARY KEY,
  op         TEXT    NOT NULL CHECK (op IN ('rename','flatten','gljson_fix','cover_move','trash_restore')),
  target     TEXT,
  from_path  TEXT,
  to_path    TEXT,
  backup_ref TEXT,                               -- 例 gameLib_backup_20261125.zip
  ok         INTEGER NOT NULL DEFAULT 1,
  detail     TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============ 数据迁移：转移 / 合并 / 同步冲突 ============
-- migration_log.op 有 CHECK 约束，新操作不复用它；历史 UI 联合查询三张表。
CREATE TABLE IF NOT EXISTS transfer_log (
  id                INTEGER PRIMARY KEY,
  batch_id          TEXT    NOT NULL,
  work_id           INTEGER,
  source_release_id INTEGER,
  target_release_id INTEGER,
  source_root       TEXT,
  target_root       TEXT,
  old_rel           TEXT,
  new_rel           TEXT,
  mode              TEXT    NOT NULL DEFAULT 'copy',
  verified          INTEGER NOT NULL DEFAULT 0,
  source_deleted    INTEGER NOT NULL DEFAULT 0,
  status            TEXT    NOT NULL DEFAULT 'done',
  detail            TEXT,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_transfer_log_batch ON transfer_log(batch_id);
CREATE INDEX IF NOT EXISTS ix_transfer_log_work ON transfer_log(work_id);
-- 库间复制 job 的状态持久化：服务重启后仍可查询；重启时 running 会被标成 interrupted。
CREATE TABLE IF NOT EXISTS transfer_job (
  id          TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  progress    INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  message     TEXT,
  token       TEXT,
  batch_id    TEXT,
  result_json TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_transfer_job_status ON transfer_job(status);
CREATE TABLE IF NOT EXISTS merge_log (
  id            INTEGER PRIMARY KEY,
  merge_id      TEXT    NOT NULL,
  source_kind   TEXT    NOT NULL,
  source_ref    TEXT,
  target_work_id INTEGER NOT NULL,
  mapping_json  TEXT,
  field_json    TEXT,
  status        TEXT    NOT NULL DEFAULT 'done',
  undone_at     TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_merge_log_target ON merge_log(target_work_id);
CREATE TABLE IF NOT EXISTS sync_conflict (
  id            INTEGER PRIMARY KEY,
  work_id       INTEGER NOT NULL,
  field         TEXT    NOT NULL,
  local_value   TEXT,
  remote_value  TEXT,
  device_id     TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  resolved_at   TEXT
);
CREATE INDEX IF NOT EXISTS ix_sync_conflict_open ON sync_conflict(work_id, resolved_at);

-- ============ 垃圾桶 ============
CREATE TABLE IF NOT EXISTS trash (
  id             INTEGER PRIMARY KEY,
  original_path  TEXT    NOT NULL,
  trashed_path   TEXT    NOT NULL,               -- 相对库根：_垃圾桶\<时间戳>\...
  size_bytes     INTEGER,
  reason         TEXT,
  trashed_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  restored_at    TEXT
);

-- 版本级软删除：目录移到 _垃圾桶\<时间戳>\，release 行保留以便还原；loadState 排除未还原项。
CREATE TABLE IF NOT EXISTS release_trash (
  id                 INTEGER PRIMARY KEY,
  release_id         INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  work_id            INTEGER NOT NULL,
  library_root_id    INTEGER NOT NULL,
  original_rel_path  TEXT    NOT NULL,
  trashed_rel_path   TEXT    NOT NULL,            -- 相对库根
  size_bytes         INTEGER,
  files_count        INTEGER,
  reason             TEXT,
  trashed_at         TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  restored_at        TEXT
);
CREATE INDEX IF NOT EXISTS ix_release_trash_open ON release_trash(release_id, restored_at);

-- 存档仓库还原审计（P-4/P-7：还原前必须可查、冲突不静默覆盖）
CREATE TABLE IF NOT EXISTS save_restore_log (
  id           INTEGER PRIMARY KEY,
  snapshot_id  INTEGER NOT NULL REFERENCES save_snapshot(id) ON DELETE CASCADE,
  mode         TEXT    NOT NULL CHECK (mode IN ('overwrite','skip-existing','merge')),
  detail_json  TEXT    NOT NULL,
  restored_at  TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============ 标签 ============
CREATE TABLE IF NOT EXISTS tag (
  id       INTEGER PRIMARY KEY,
  label    TEXT    NOT NULL UNIQUE,
  kind     TEXT    NOT NULL DEFAULT 'content' CHECK (kind IN ('content','meta','custom')),
  is_builtin INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS work_tag (
  work_id INTEGER NOT NULL REFERENCES work(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (work_id, tag_id)
);

-- ============ 视图：库列表（给界面用） ============
CREATE VIEW IF NOT EXISTS v_library AS
SELECT
  w.id            AS work_id,
  r.id            AS release_id,
  COALESCE(w.display_name, w.rj_code || '_' || w.title_jp) AS shown_name,
  w.display_name, w.title_jp, w.rj_code, w.circle, w.release_date,
  w.cover_path, w.cover_source,
  r.library_root_id, lr.path AS root_path, r.rel_path,
  r.category, r.engine, r.size_bytes, r.exe_rel,
  ts.label        AS translation_status,
  r.status, r.platform, w.locked
FROM work w
JOIN release r      ON r.work_id = w.id
JOIN library_root lr ON lr.id = r.library_root_id
LEFT JOIN ts_option ts ON ts.id = r.translation_status_id;

-- ============ 人工复核（与旧候选表兼容） ============
CREATE TABLE IF NOT EXISTS candidate_detail (
  candidate_id INTEGER PRIMARY KEY REFERENCES scan_candidate(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT,
  exe_rel TEXT,
  structure TEXT NOT NULL CHECK (structure IN ('direct','wrapped','collection')),
  rj_source TEXT,
  game_type TEXT,                                  -- 人工预处理：RPG / ADV / ACT / SLG / OTHER
  draft_id  INTEGER REFERENCES archive_draft(id) ON DELETE SET NULL,
  has_fullsave INTEGER NOT NULL DEFAULT 0
);
-- 候选目录里识别到的全部可启动文件（exe / 批处理 / 快捷方式），入库时由玩家选择其一。
CREATE TABLE IF NOT EXISTS candidate_launch (
  candidate_id INTEGER NOT NULL REFERENCES scan_candidate(id) ON DELETE CASCADE,
  rel_path     TEXT    NOT NULL,                 -- 相对 release 目录（rel_path）的启动文件
  kind         TEXT    NOT NULL CHECK (kind IN ('exe','cmd','lnk')),
  sort         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (candidate_id, rel_path)
);
-- 已入库版本保留全部启动文件候选，chosen=1 的是当前启动入口。
CREATE TABLE IF NOT EXISTS release_launch (
  release_id INTEGER NOT NULL REFERENCES release(id) ON DELETE CASCADE,
  rel_path   TEXT    NOT NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('exe','cmd','lnk')),
  sort       INTEGER NOT NULL DEFAULT 0,
  chosen     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (release_id, rel_path)
);
-- 扫描识别到的翻译资源与存档位置（只登记，不移动文件）。
CREATE TABLE IF NOT EXISTS candidate_translation (
  candidate_id INTEGER NOT NULL REFERENCES scan_candidate(id) ON DELETE CASCADE,
  rel_path     TEXT    NOT NULL,
  kind         TEXT    NOT NULL CHECK (kind IN ('json','loader','mtool_dir','other')),
  sort         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (candidate_id, rel_path)
);
CREATE TABLE IF NOT EXISTS candidate_save (
  candidate_id INTEGER NOT NULL REFERENCES scan_candidate(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL CHECK (kind IN ('in_game','localLow','roaming','docs','custom')),
  path         TEXT    NOT NULL,                 -- in_game 为相对路径；external 支持 %USERPROFILE% 等环境变量
  target       TEXT    NOT NULL DEFAULT 'in_game' CHECK (target IN ('in_game','external')),
  sort         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (candidate_id, kind, path)
);
CREATE TABLE IF NOT EXISTS candidate_dlsite (
  candidate_id INTEGER PRIMARY KEY REFERENCES scan_candidate(id) ON DELETE CASCADE,
  result_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_decision (
  candidate_id INTEGER PRIMARY KEY REFERENCES scan_candidate(id) ON DELETE CASCADE,
  release_id INTEGER REFERENCES release(id) ON DELETE SET NULL,
  rj_choice TEXT CHECK (rj_choice IN ('none','local','dlsite')),
  decided_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
-- 对账证据独立于作品、版本和安装记录。
CREATE TABLE IF NOT EXISTS review_input_scan (
  root TEXT PRIMARY KEY,
  digest TEXT
);
CREATE TABLE IF NOT EXISTS review_mtool_snapshot (
  root TEXT PRIMARY KEY REFERENCES review_input_scan(root) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  data TEXT NOT NULL
);
-- 种子由 openLibrary 在首次建库事务中写入，不会在重启时恢复已删除的选项。
-- 重复检测：用户确认“并非重复”的分组。只影响提示，不合并、不改动任何作品/版本/文件。
CREATE TABLE IF NOT EXISTS duplicate_ignore (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_key TEXT NOT NULL UNIQUE,
  work_ids TEXT NOT NULL,
  title TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);