"""小型本地知识库：txt → 分段 → BM25 检索（中文按字二元组，英文按单词）。

纯 Python 标准库实现，单次检索毫秒级，不依赖任何模型或云端服务。
"""
import math
import os
import re
import threading
from collections import Counter

ROOT = os.path.dirname(os.path.abspath(__file__))
KB_DIR = os.path.join(ROOT, "data", "kb")

MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_CHUNK_CHARS = 420
MIN_CHUNK_CHARS = 60

TOKEN_RE = re.compile(
    r"[\u4e00-\u9fff]+|[a-zA-Z][a-zA-Z0-9+#._-]*|[0-9]+(?:\.[0-9]+)?"
)
SENT_SPLIT_RE = re.compile(r"(?<=[。！？!?；;])")

STOP_CHARS = set(
    "的了呢吗啊吧呀哦嗯哈嘛啦是在有和就都也我你他她它们这那哪个一不人着过地得与及而但或很还把被给让向从对为以于之其此等"
)
# 含这些字（语气词、疑问词）的二元组直接忽略
PARTICLE_CHARS = set("的了呢吗啊吧呀哦嗯哈嘛啦着过地得什么怎么哪谁啥")
# 关键词展示时优先选“干净”的词（不含功能字）
WEAK_CHARS = PARTICLE_CHARS | set(
    "是在有和与及而但就都也我你他她它们这那哪个一不人把被给让向从到对为以于之其此等生示"
)
STOP_BIGRAMS = {
    "这个", "那个", "时候", "的话", "一些", "关于", "你的", "你们", "介绍", "绍一",
    "说说", "讲一", "讲讲", "简单", "单说", "谈谈", "聊一", "聊聊", "问一", "一是",
    "不是", "没有", "有没", "我们", "你是", "你觉", "觉得", "可以", "是否", "请问",
    "能否", "一下", "如何",
}
STOP_WORDS = {
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "am",
    "to", "of", "and", "or", "in", "on", "at", "for", "with", "that", "this",
    "these", "those", "it", "its", "as", "by", "from", "you", "your", "yours",
    "we", "our", "us", "i", "me", "my", "can", "could", "would", "should", "will",
    "shall", "may", "might", "must", "do", "does", "did", "done", "have", "has",
    "had", "what", "how", "why", "when", "where", "which", "who", "whom", "about",
    "tell", "please", "introduce", "describe", "explain", "say", "talk", "some",
    "any", "if", "then", "so", "but", "not", "no", "yes", "ok", "okay", "there",
    "here", "they", "them", "their", "he", "she", "his", "her", "also", "just",
    "like", "more", "most", "very", "too", "than", "up", "out", "into", "over",
    "under", "again", "one", "two",
}


def tokenize(text):
    """中文连续片段切成字二元组，英文/数字切成小写单词。"""
    tokens = []
    for m in TOKEN_RE.finditer(text or ""):
        piece = m.group(0)
        ch = piece[0]
        if "\u4e00" <= ch <= "\u9fff":
            if len(piece) == 1:
                if piece not in STOP_CHARS:
                    tokens.append(piece)
                continue
            for i in range(len(piece) - 1):
                bg = piece[i : i + 2]
                if bg in STOP_BIGRAMS:
                    continue
                if bg[0] in PARTICLE_CHARS or bg[1] in PARTICLE_CHARS:
                    continue
                if bg[0] in STOP_CHARS and bg[1] in STOP_CHARS:
                    continue
                tokens.append(bg)
        elif ch.isalpha():
            w = piece.lower().strip("._-")
            if len(w) >= 2 and w not in STOP_WORDS:
                tokens.append(w)
        else:
            tokens.append(piece.lower())
    return tokens


def _split_long(para, max_len):
    out = []
    buf = ""
    for sent in SENT_SPLIT_RE.split(para):
        sent = sent.strip()
        if not sent:
            continue
        if len(buf) + len(sent) <= max_len:
            buf += sent
            continue
        if buf:
            out.append(buf)
            buf = ""
        while len(sent) > max_len:
            out.append(sent[:max_len])
            sent = sent[max_len:]
        buf = sent
    if buf:
        out.append(buf)
    return out


def chunk_text(text, max_len=MAX_CHUNK_CHARS, min_len=MIN_CHUNK_CHARS):
    """按空行/段落切分；过长的段落按句子再切；过短的段落尽量并入相邻段落。"""
    text = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    paras = []
    cur = []
    for raw in text.split("\n"):
        line = raw.strip()
        if not line:
            if cur:
                paras.append("\n".join(cur))
                cur = []
        else:
            cur.append(line)
    if cur:
        paras.append("\n".join(cur))

    pieces = []
    for p in paras:
        if len(p) <= max_len:
            pieces.append(p)
        else:
            pieces.extend(_split_long(p, max_len))

    chunks = []
    for p in pieces:
        if chunks and len(chunks[-1]) < min_len and len(chunks[-1]) + 1 + len(p) <= max_len:
            chunks[-1] = chunks[-1] + "\n" + p
        else:
            chunks.append(p)
    if (
        len(chunks) >= 2
        and len(chunks[-1]) < min_len
        and len(chunks[-2]) + 1 + len(chunks[-1]) <= max_len
    ):
        chunks[-2] = chunks[-2] + "\n" + chunks[-1]
        chunks.pop()
    return chunks


def _decode(raw):
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise ValueError("无法识别文件编码，请使用 UTF-8 保存为 .txt")


def _safe_name(name):
    raw = (name or "").strip()
    if not raw or "/" in raw or "\\" in raw or ".." in raw:
        raise ValueError("文件名无效")
    if raw.startswith("."):
        raise ValueError("文件名无效")
    if not raw.lower().endswith(".txt"):
        raise ValueError("目前仅支持 .txt 文件")
    return raw


def _clean_terms(terms):
    """关键词展示：优先保留不含功能字的词，避免出现“的区”“是什”这类碎片。"""
    clean = [t for t in terms if all(ch not in WEAK_CHARS for ch in t)]
    return clean if clean else list(terms)


class KnowledgeBase:
    def __init__(self, directory=KB_DIR):
        self.dir = directory
        self._lock = threading.Lock()
        self._chunks = []
        self._df = Counter()
        self._postings = {}
        self._files = {}
        self._avgdl = 1.0
        os.makedirs(self.dir, exist_ok=True)
        self._rebuild()

    def _rebuild(self):
        chunks = []
        files = {}
        total_chars = 0
        try:
            names = sorted(os.listdir(self.dir))
        except OSError:
            names = []
        for fn in names:
            if fn.startswith(".") or not fn.lower().endswith(".txt"):
                continue
            path = os.path.join(self.dir, fn)
            if not os.path.isfile(path):
                continue
            try:
                with open(path, "rb") as f:
                    text = _decode(f.read())
            except Exception:  # noqa: BLE001
                continue
            pieces = chunk_text(text)
            files[fn] = {"name": fn, "chars": len(text), "chunks": len(pieces)}
            total_chars += len(text)
            for i, piece in enumerate(pieces):
                toks = tokenize(piece)
                chunks.append(
                    {
                        "file": fn,
                        "index": i,
                        "text": piece,
                        "tf": Counter(toks),
                        "len": max(1, len(toks)),
                    }
                )
        df = Counter()
        postings = {}
        for ci, ch in enumerate(chunks):
            for term, tf in ch["tf"].items():
                df[term] += 1
                postings.setdefault(term, []).append((ci, tf))
        self._chunks = chunks
        self._df = df
        self._postings = postings
        self._files = files
        self._total_chars = total_chars
        self._avgdl = (sum(c["len"] for c in chunks) / len(chunks)) if chunks else 1.0

    def stats(self):
        with self._lock:
            return {
                "files": [self._files[k] for k in sorted(self._files)],
                "total_chunks": len(self._chunks),
                "total_chars": self._total_chars,
            }

    def add_file(self, name, raw):
        base = _safe_name(name)
        if len(raw) > MAX_FILE_BYTES:
            raise ValueError("文件超过 5MB 限制")
        text = _decode(raw)
        if not text.strip():
            raise ValueError("文件内容为空")
        path = os.path.join(self.dir, base)
        tmp = path + ".tmp"
        with self._lock:
            os.makedirs(self.dir, exist_ok=True)
            with open(tmp, "wb") as f:
                f.write(text.encode("utf-8"))
            os.replace(tmp, path)
            self._rebuild()
            return dict(self._files[base])

    def remove_file(self, name):
        base = _safe_name(name)
        path = os.path.join(self.dir, base)
        with self._lock:
            if not os.path.isfile(path):
                raise ValueError("文件不存在")
            os.remove(path)
            self._rebuild()
        return base

    def search(self, query, k=4):
        try:
            k = max(1, min(int(k), 10))
        except (TypeError, ValueError):
            k = 4
        with self._lock:
            q_counts = Counter(tokenize(query))
            if not q_counts or not self._chunks:
                return {"keywords": [], "results": []}

            n_docs = len(self._chunks)
            avgdl = self._avgdl or 1.0
            k1, b = 1.5, 0.75
            scores = {}
            matched_by_chunk = {}
            idf = {}
            for term in q_counts:
                posting = self._postings.get(term)
                if not posting:
                    continue
                df = self._df[term]
                term_idf = math.log(1.0 + (n_docs - df + 0.5) / (df + 0.5))
                idf[term] = term_idf
                for ci, tf in posting:
                    ch = self._chunks[ci]
                    denom = tf + k1 * (1.0 - b + b * ch["len"] / avgdl)
                    scores[ci] = scores.get(ci, 0.0) + term_idf * (tf * (k1 + 1.0) / denom)
                    matched_by_chunk.setdefault(ci, []).append(term)

            total_terms = len(q_counts)
            ranked = []
            for ci, score in scores.items():
                matched = set(matched_by_chunk[ci])
                coverage = len(matched) / total_terms if total_terms else 0.0
                # 覆盖更多查询词的结果获得少量加分，用于近似分数的排序取舍
                ranked.append((score * (0.85 + 0.15 * coverage), coverage, ci, matched))
            ranked.sort(key=lambda x: (-x[0], -x[1], x[2]))
            # 只沾到一个常见词的低相关段落直接过滤，宁缺毋滥
            if ranked:
                cutoff = ranked[0][0] * 0.25
                ranked = [r for r in ranked if r[0] >= cutoff] or ranked[:1]

            results = []
            top_terms = set()
            for rank, (final, coverage, ci, matched) in enumerate(ranked[:k]):
                ch = self._chunks[ci]
                terms = _clean_terms(sorted(matched, key=lambda t: -idf.get(t, 0.0)))
                if rank < 2:
                    top_terms.update(terms[:6])
                results.append(
                    {
                        "file": ch["file"],
                        "index": ch["index"] + 1,
                        "text": ch["text"],
                        "score": round(final, 3),
                        "coverage": round(coverage, 2),
                        "matched": terms[:8],
                    }
                )
            keywords = sorted(top_terms, key=lambda t: -idf.get(t, 0.0))[:8]
            return {"keywords": keywords, "results": results}
