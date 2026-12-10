# -*- coding: utf-8 -*-
"""
微信 4.0 聊天记录提取器（配合 find_all_keys.py 使用）

用法:
    python extract_chats.py contacts <db_dir> <keys_file> <work_dir> <out_json>
    python extract_chats.py chat <db_dir> <keys_file> <work_dir> <out_json> <username>

功能:
    contacts —— 解密 contact/session/message 库（带缓存），列出所有会话及消息数
    chat     —— 解密并导出指定会话的全部消息（含发送方向判断）

微信 4.0 数据规则（与 yuerhoo/WeChatDecryptExporter、328336690/wechat-decrypt 一致）:
    1) 每个会话一张表，表名 = 'Msg_' + md5(username)；分散在 message/message_N.db
    2) 每个消息库内有 Name2Id 表（rowid -> user_name），用于 real_sender_id 反查
    3) local_type 高位带标志位，需 & 0xFFFFFFFF
    4) message_content 在 WCDB_CT_message_content==4 时是 zstd 压缩的 blob
    5) 数据库为 SQLCipher 4: AES-256-CBC + HMAC-SHA512, page=4096, reserve=80
"""
import hashlib
import json
import os
import re
import struct
import sys
import hmac as hmac_mod
import sqlite3
import time

# ---------------------------------------------------------------- 常量
PAGE_SZ = 4096
KEY_SZ = 32
SALT_SZ = 16
IV_SZ = 16
HMAC_SZ = 64
RESERVE_SZ = 80            # IV(16) + HMAC(64)
SQLITE_HDR = b'SQLite format 3\x00'
WAL_HEADER_SZ = 32
WAL_FRAME_HEADER_SZ = 24
MASK = 0xFFFFFFFF

# zstd 解压（zstandard 包；Python 3.14 可退回标准库 compression.zstd）
try:
    import zstandard as _zstd_mod
    _zstd = _zstd_mod.ZstdDecompressor()
except Exception:
    try:
        from compression import zstd as _py_zstd
        _zstd = None
        def _zstd_decompress(data):
            return _py_zstd.decompress(data)
    except Exception:
        _zstd = None
        _zstd_decompress = None

# local_type -> 中文名
TYPE_NAMES = {1: '文本', 3: '图片', 34: '语音', 43: '视频', 47: '表情',
              48: '位置', 49: '文件/链接', 10000: '系统提示'}
SENDER_RE = re.compile(r'^([A-Za-z0-9_\-@.]{3,64}):\n')   # 群消息 "发送人:\n" 前缀
TITLE_RE = re.compile(r'<title>(.*?)(?:</title>|$)', re.S)

def log(*a):
    print(*a, flush=True)

# ---------------------------------------------------------------- 解密核心
def decrypt_page(enc_key, page_data, pgno):
    """解密单页，输出标准 4096 字节 SQLite 页"""
    iv = page_data[PAGE_SZ - RESERVE_SZ: PAGE_SZ - RESERVE_SZ + IV_SZ]
    if pgno == 1:
        encrypted = page_data[SALT_SZ: PAGE_SZ - RESERVE_SZ]
        plain = aes_cbc_decrypt(enc_key, iv, encrypted)
        return bytearray(SQLITE_HDR + plain + b'\x00' * RESERVE_SZ)
    encrypted = page_data[: PAGE_SZ - RESERVE_SZ]
    plain = aes_cbc_decrypt(enc_key, iv, encrypted)
    return bytearray(plain + b'\x00' * RESERVE_SZ)

def aes_cbc_decrypt(key, iv, data):
    # pycryptodome；若缺失则报错退出（依赖已在安装步骤装好）
    from Crypto.Cipher import AES
    pad = (-len(data)) % 16
    if pad:
        data = data + b'\x00' * pad
    return AES.new(key, AES.MODE_CBC, iv).decrypt(data)

def decrypt_wal(wal_path, out_path, enc_key):
    """把 WAL 里属于当前周期的已提交帧解密后回写到主库副本"""
    if not os.path.exists(wal_path):
        return 0
    wal_size = os.path.getsize(wal_path)
    if wal_size <= WAL_HEADER_SZ:
        return 0
    frame_size = WAL_FRAME_HEADER_SZ + PAGE_SZ
    patched = 0
    with open(wal_path, 'rb') as wf, open(out_path, 'r+b') as df:
        hdr = wf.read(WAL_HEADER_SZ)
        wal_salt1 = struct.unpack('>I', hdr[16:20])[0]
        wal_salt2 = struct.unpack('>I', hdr[20:24])[0]
        while wf.tell() + frame_size <= wal_size:
            fh = wf.read(WAL_FRAME_HEADER_SZ)
            if len(fh) < WAL_FRAME_HEADER_SZ:
                break
            pgno = struct.unpack('>I', fh[0:4])[0]
            fs1 = struct.unpack('>I', fh[8:12])[0]
            fs2 = struct.unpack('>I', fh[12:16])[0]
            ep = wf.read(PAGE_SZ)
            if len(ep) < PAGE_SZ or pgno == 0 or pgno > 1000000:
                continue
            if fs1 != wal_salt1 or fs2 != wal_salt2:
                continue          # 旧周期遗留的帧，跳过
            df.seek((pgno - 1) * PAGE_SZ)
            df.write(decrypt_page(enc_key, ep, pgno))
            patched += 1
    return patched

def decrypt_database(db_path, out_path, enc_key):
    """全量解密一个库到 out_path（先 HMAC 验证第 1 页）"""
    with open(db_path, 'rb') as f:
        page1 = f.read(PAGE_SZ)
    if len(page1) < PAGE_SZ:
        return False
    salt = page1[:SALT_SZ]
    # 派生 HMAC 密钥并校验第 1 页
    mac_salt = bytes(b ^ 0x3a for b in salt)
    mac_key = hashlib.pbkdf2_hmac('sha512', enc_key, mac_salt, 2, dklen=KEY_SZ)
    hm = hmac_mod.new(mac_key, page1[SALT_SZ: PAGE_SZ - RESERVE_SZ + IV_SZ], hashlib.sha512)
    hm.update(struct.pack('<I', 1))
    if hm.digest() != page1[PAGE_SZ - HMAC_SZ: PAGE_SZ]:
        return False
    total = os.path.getsize(db_path) // PAGE_SZ
    with open(db_path, 'rb') as fin, open(out_path, 'wb') as fout:
        for pgno in range(1, total + 1):
            page = fin.read(PAGE_SZ)
            if len(page) < PAGE_SZ:
                page = page + b'\x00' * (PAGE_SZ - len(page))
            fout.write(decrypt_page(enc_key, page, pgno))
    # WAL 回放，保证拿到最新消息
    decrypt_wal(db_path + '-wal', out_path, enc_key)
    return True

def ensure_decrypted(db_dir, rel, keys, work_dir):
    """把 db_dir/rel 解密到 work_dir/rel（mtime 缓存：源文件没更新就复用）"""
    src = os.path.join(db_dir, rel.replace('/', os.sep))
    dst = os.path.join(work_dir, rel.replace('/', os.sep))
    if not os.path.exists(src):
        return None
    kinfo = keys.get(rel) or keys.get(rel.replace('/', '\\'))
    if not kinfo:
        return None
    if os.path.exists(dst):
        if os.path.getmtime(dst) >= os.path.getmtime(src):
            return dst
        os.remove(dst)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    enc_key = bytes.fromhex(kinfo['enc_key'])
    t0 = time.time()
    ok = decrypt_database(src, dst, enc_key)
    if ok:
        log('  [解密] %s (%.1fMB, %.1fs)' % (rel, os.path.getsize(src) / 1048576, time.time() - t0))
        return dst
    log('  [失败] %s —— 密钥不匹配，可能需要重新提取密钥' % rel)
    return None

def load_keys(keys_file):
    with open(keys_file, 'r', encoding='utf-8') as f:
        return json.load(f)

# ---------------------------------------------------------------- 联系人/会话
def rel_paths(db_dir, prefix):
    """列出 db_dir 下相对路径（正斜杠形式）"""
    out = []
    base = os.path.join(db_dir, prefix)
    d = os.path.dirname(base)
    if not os.path.isdir(d):
        return out
    stem = os.path.basename(prefix)
    for fn in os.listdir(d):
        if fn.startswith(stem) and fn.endswith('.db'):
            out.append(prefix.split('/')[0] + '/' + fn)
    return sorted(out)

def ro(db_path):
    c = sqlite3.connect(db_path)
    c.text_factory = lambda b: b.decode('utf-8', 'replace')
    return c

def display_name(remark, nick, username):
    return remark or nick or username

def cmd_contacts(db_dir, keys_file, work_dir, out_json):
    keys = load_keys(keys_file)
    log('[1/4] 解密 contact / session / message 库...')
    contact_db = ensure_decrypted(db_dir, 'contact/contact.db', keys, work_dir)
    session_db = ensure_decrypted(db_dir, 'session/session.db', keys, work_dir)

    # 联系人显示名
    contacts_map = {}
    if contact_db:
        c = ro(contact_db)
        try:
            for un, nick, rm in c.execute('SELECT username, nick_name, remark FROM contact'):
                contacts_map[un] = (rm or '', nick or '')
        except Exception as e:
            log('  [警告] contact 表读取失败: %s' % e)
        c.close()
    log('  联系人: %d 个' % len(contacts_map))

    # 消息分库
    msg_rels = [r for r in rel_paths(db_dir, 'message/message_')
                if 'fts' not in r and 'resource' not in r]
    log('  消息分库: %d 个' % len(msg_rels))

    # 扫描所有 Msg_ 表，按 Name2Id 反查 username，统计条数
    log('[2/4] 扫描消息表...')
    counts = {}       # username -> 条数
    for rel in msg_rels:
        path = ensure_decrypted(db_dir, rel, keys, work_dir)
        if not path:
            continue
        c = ro(path)
        try:
            tables = [t[0] for t in c.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")]
            if not tables:
                c.close(); continue
            n2i = {}
            try:
                for rid, un in c.execute('SELECT rowid, user_name FROM Name2Id'):
                    n2i['Msg_' + hashlib.md5(un.encode()).hexdigest()] = un
            except Exception:
                pass
            for t in tables:
                un = n2i.get(t)
                if not un:
                    continue
                try:
                    n = c.execute('SELECT COUNT(*) FROM [%s]' % t).fetchone()[0]
                except Exception:
                    continue
                if n:
                    counts[un] = counts.get(un, 0) + n
        finally:
            c.close()

    # 会话表：最近时间 + 摘要
    log('[3/4] 读取会话列表...')
    sessions = {}
    if session_db:
        c = ro(session_db)
        try:
            for un, ts, summary in c.execute(
                    'SELECT username, last_timestamp, summary FROM SessionTable'):
                sessions[un] = (ts or 0, summary or '')
        except Exception as e:
            log('  [警告] SessionTable 读取失败: %s' % e)
        c.close()

    # 合并输出：以「有消息」的会话为主，按最近时间排序
    log('[4/4] 生成联系人清单...')
    items = []
    un_all = set(counts) | set(sessions)
    for un in un_all:
        is_group = un.endswith('@chatroom')
        rm, nick = contacts_map.get(un, ('', ''))
        if not is_group and not rm and not nick and un.startswith('wxid_'):
            continue          # 没有任何备注/昵称的 wxid（多为陌生会话），不列出来
        disp = display_name(rm, nick, un)
        ts, summary = sessions.get(un, (0, ''))
        items.append({
            'username': un,
            'display': disp,
            'isGroup': is_group,
            'msgCount': counts.get(un, 0),
            'lastTime': ts,
            'summary': (summary or '')[:60],
        })
    items.sort(key=lambda x: -x['lastTime'] if x['lastTime'] else -x['msgCount'])
    with open(out_json, 'w', encoding='utf-8') as f:
        json.dump({'accounts_dir': db_dir, 'contacts': items}, f, ensure_ascii=False)
    log('[完成] %d 个会话 -> %s' % (len(items), out_json))

# ---------------------------------------------------------------- 单会话导出
def cmd_chat(db_dir, keys_file, work_dir, out_json, username):
    keys = load_keys(keys_file)
    is_group = username.endswith('@chatroom')
    table = 'Msg_' + hashlib.md5(username.encode()).hexdigest()

    # 显示名
    display = username
    contacts_map = {}
    contact_db = ensure_decrypted(db_dir, 'contact/contact.db', keys, work_dir)
    if contact_db:
        c = ro(contact_db)
        try:
            for un, nick, rm in c.execute('SELECT username, nick_name, remark FROM contact'):
                contacts_map[un] = (rm or '', nick or '')
            if username in contacts_map:
                rm, nick = contacts_map[username]
                display = display_name(rm, nick, username)
        finally:
            c.close()

    # 定位消息表所在分库（gh_ 开头走 biz_message）
    prefix = 'message/biz_message_' if username.startswith('gh_') else 'message/message_'
    msg_rels = [r for r in rel_paths(db_dir, prefix)
                if 'fts' not in r and 'resource' not in r]

    messages = []
    for rel in msg_rels:
        path = ensure_decrypted(db_dir, rel, keys, work_dir)
        if not path:
            continue
        c = ro(path)
        try:
            hit = c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                            (table,)).fetchone()
            if not hit:
                continue
            n2i = {}
            try:
                for rid, un in c.execute('SELECT rowid, user_name FROM Name2Id'):
                    n2i[rid] = un
            except Exception:
                pass
            for ts, sseq, rid, lt, raw, ct in c.execute(
                    'SELECT create_time, sort_seq, real_sender_id, local_type, '
                    'message_content, WCDB_CT_message_content FROM [%s]' % table):
                if ts is None:
                    continue
                tcode = (lt or 0) & MASK
                content = decode_content(raw, ct)
                sender = n2i.get(rid) if rid else None
                m = SENDER_RE.match(content or '')
                if sender is None and m:
                    sender = m.group(1)
                if m:
                    content = content[m.end():]
                if tcode == 10000:
                    role = 'system'
                elif sender and sender == username:
                    role = 'them'
                else:
                    role = 'me'
                # 群聊时解析每个成员的显示名（备注 > 昵称 > wxid）
                sender_name = ''
                if is_group and sender:
                    rm, nick = contacts_map.get(sender, ('', ''))
                    sender_name = display_name(rm, nick, sender)
                text = brief_text(tcode, content or '')
                if text is None:
                    continue
                messages.append({'t': ts, 'seq': sseq or 0, 'sender': role,
                                 'name': sender_name,
                                 'type': tcode, 'text': text})
        finally:
            c.close()

    messages.sort(key=lambda x: (x['t'], x['seq']))
    with open(out_json, 'w', encoding='utf-8') as f:
        json.dump({'username': username, 'display': display, 'isGroup': is_group,
                   'messages': messages}, f, ensure_ascii=False)
    log('[完成] %d 条消息 -> %s' % (len(messages), out_json))

def decode_content(raw, ct):
    """正文解码：ct==4 表示 zstd 压缩 blob"""
    if raw is None:
        return ''
    if isinstance(raw, (bytes, bytearray)):
        data = bytes(raw)
        if ct == 4:
            if _zstd is not None:
                try:
                    return _zstd.decompress(data).decode('utf-8', 'replace')
                except Exception:
                    try:
                        return _zstd.decompressobj().decompress(data).decode('utf-8', 'replace')
                    except Exception:
                        pass
            elif _zstd_decompress is not None:
                try:
                    return _zstd_decompress(data).decode('utf-8', 'replace')
                except Exception:
                    pass
            return '[压缩内容解压失败]'
        try:
            return data.decode('utf-8', 'replace')
        except Exception:
            return repr(data[:60])
    return str(raw)

def brief_text(tcode, content):
    """按类型产出占位文本；返回 None 表示丢弃（空系统消息等）"""
    if tcode == 1:
        return content.strip() or None
    if tcode == 3:
        return '[图片]'
    if tcode == 34:
        return '[语音]'
    if tcode == 43:
        return '[视频]'
    if tcode == 47:
        return '[表情]'
    if tcode == 48:
        return '[位置]'
    if tcode == 10000:
        # 系统提示（撤回/拍一拍等），纯文本
        return content.strip() or None
    if tcode == 49:
        m = TITLE_RE.search(content)
        return ('[链接] ' + m.group(1).strip()) if m and m.group(1).strip() else '[文件/链接]'
    # 其他类型：有可读文本就保留，否则占位
    if content and not content.startswith('<'):
        return content[:200]
    return '[%s]' % TYPE_NAMES.get(tcode, '类型%d' % tcode)

# ---------------------------------------------------------------- 入口
def main():
    if len(sys.argv) < 6:
        log('用法: python extract_chats.py contacts|chat <db_dir> <keys_file> <work_dir> <out_json> [username]')
        sys.exit(2)
    mode = sys.argv[1]
    db_dir, keys_file, work_dir, out_json = sys.argv[2:6]
    if not os.path.exists(keys_file):
        log('[错误] 密钥文件不存在: %s —— 请先在程序里点击「提取密钥」' % keys_file)
        sys.exit(1)
    os.makedirs(work_dir, exist_ok=True)
    if mode == 'contacts':
        cmd_contacts(db_dir, keys_file, work_dir, out_json)
    elif mode == 'chat':
        if len(sys.argv) < 7:
            log('[错误] chat 模式需要 username 参数')
            sys.exit(2)
        cmd_chat(db_dir, keys_file, work_dir, out_json, sys.argv[6])
    else:
        log('[错误] 未知模式: %s' % mode)
        sys.exit(2)

if __name__ == '__main__':
    main()
