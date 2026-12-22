"""Turn a chat reply (markdown) into text a voice should say.

Chat replies are written for the screen: headings, bullets, tables, bold,
emoji. Sent to a TTS engine as-is, those come out as spoken symbols ("hash
hash", "pipe", "dash dash dash") instead of speech. This keeps the words and
drops the formatting, ending each heading, list item and table row as a
sentence so the voice pauses where the reader's eye would.
"""

import re

# What one /voice/speak call may send to the engine, after cleaning.
MAX_SPOKEN_CHARS = 2500

_FENCE = re.compile(r"^\s*(```|~~~)")
_HR = re.compile(r"^\s*([-*_]\s*){3,}$")
_TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")
_HEADING = re.compile(r"^\s*#{1,6}\s+")
_QUOTE = re.compile(r"^\s*>+\s?")
_BULLET = re.compile(r"^\s*(?:[-*+•]|\d{1,3}[.)])\s+")
_IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_BOLD = re.compile(r"(\*\*|__)(.+?)\1")
_ITALIC = re.compile(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])|(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])")
_CODE = re.compile(r"`([^`]*)`")
_STRIKE = re.compile(r"~~(.+?)~~")
_HTML = re.compile(r"</?[a-zA-Z][^>]*>")
# Pictographs, symbols and their joiners/variation selectors: read aloud as
# their names ("red circle"), never meaningful in a spoken answer.
_EMOJI = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U00002B00-\U00002BFF"
    "\U0001F1E6-\U0001F1FF\u200d\ufe0f\u20e3]"
)
_LEFTOVER = re.compile(r"[#*_|`>]+")
_SPACES = re.compile(r"\s+")
_ENDS_SENTENCE = re.compile(r"[.!?:;।…]$")


def _inline(text: str) -> str:
    text = _IMAGE.sub(r"\1", text)
    text = _LINK.sub(r"\1", text)
    text = _CODE.sub(r"\1", text)
    text = _BOLD.sub(r"\2", text)
    text = _ITALIC.sub(lambda m: m.group(1) or m.group(2), text)
    text = _STRIKE.sub(r"\1", text)
    text = _HTML.sub(" ", text)
    text = _EMOJI.sub("", text)
    text = _LEFTOVER.sub(" ", text)
    return _SPACES.sub(" ", text).strip()


def _sentence(text: str) -> str:
    return text if _ENDS_SENTENCE.search(text) else text + "."


def to_speakable(markdown: str, max_chars: int = MAX_SPOKEN_CHARS) -> str:
    lines = markdown.replace("\r\n", "\n").split("\n")
    out: list[str] = []
    for i, raw in enumerate(lines):
        if _FENCE.match(raw) or _HR.match(raw) or _TABLE_SEP.match(raw):
            continue
        line = raw.strip()
        if not line:
            continue
        if line.startswith("|") or line.count("|") >= 2:
            # A table row. The header row (the one just above the |---|
            # separator) is column names, noise when heard; each other row
            # becomes one sentence of its cells.
            if i + 1 < len(lines) and _TABLE_SEP.match(lines[i + 1]):
                continue
            cells = [_inline(c) for c in line.strip("|").split("|")]
            line = ", ".join(c for c in cells if c)
        else:
            line = _inline(_BULLET.sub("", _QUOTE.sub("", _HEADING.sub("", line))))
        if line:
            out.append(line)

    # A pause between parts; the last one is left as written.
    spoken = " ".join([_sentence(part) for part in out[:-1]] + out[-1:])
    if len(spoken) <= max_chars:
        return spoken
    # Too long for one call: stop at the last sentence that fits, not mid-word.
    cut = spoken[:max_chars]
    end = max(cut.rfind(". "), cut.rfind("? "), cut.rfind("! "), cut.rfind("। "))
    return cut[: end + 1] if end > 0 else cut.rsplit(" ", 1)[0]
