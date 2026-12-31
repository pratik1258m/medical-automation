"""Pure-Python medicine, packing, company, and bill-number matching helpers.

Has zero Win32/pywin32 dependencies so it can be imported and unit-tested directly
on macOS, Linux, or Windows.
"""
from difflib import SequenceMatcher
import random
import re

NON_STRENGTH_MODIFIERS = {"cv", "pm", "ds", "sr", "xr", "er", "cr", "mr", "dt", "md", "od", "bd", "forte", "plus", "extra", "max", "ls", "am", "mf", "dp", "h", "a", "m", "d", "o", "p"}

_DOSAGE_FORM_MAP = {
    "tab": "tablet", "tabs": "tablet", "tablet": "tablet", "tablets": "tablet",
    "cap": "capsule", "caps": "capsule", "capsule": "capsule", "capsules": "capsule",
    "syp": "liquid", "syrup": "liquid", "susp": "liquid", "suspension": "liquid",
    "elixir": "liquid", "sol": "liquid", "soln": "liquid", "solution": "liquid",
    "gel": "topical", "cream": "topical", "oint": "topical", "ointment": "topical", "lotion": "topical",
    "drop": "drops", "drops": "drops",
    "inj": "injection", "injection": "injection", "vial": "injection", "vials": "injection", "amp": "injection", "amps": "injection",
    "spray": "spray", "spr": "spray", "inhaler": "spray", "respule": "spray", "respules": "spray", "rotacap": "spray", "rotacaps": "spray",
    "powder": "powder", "sachet": "powder",
}

def _extract_dosage_form(desc, packing=""):
    """Extract canonical dosage form family ('tablet', 'injection', 'liquid', 'topical', etc.)."""
    # Check description first (explicit words like TAB, INJ, ELIXIR, SYP, GEL)
    for src in (desc, packing):
        toks = re.findall(r"[a-z]+", str(src or "").lower())
        for t in toks:
            if t in _DOSAGE_FORM_MAP:
                return _DOSAGE_FORM_MAP[t]
    # Fallback to compact packing codes like '20T', '15C', '10ML', '2ML'
    pk = str(packing or "").lower().strip()
    if re.search(r"\b\d+\s*t\b", pk):
        return "tablet"
    if re.search(r"\b\d+\s*c\b", pk):
        return "capsule"
    if re.search(r"\b\d+(?:\.\d+)?\s*ml\b", pk):
        return "liquid_or_inj"
    return ""

DOSAGE_WORDS = {
    "tab", "tabs", "tablet", "tablets", "cap", "caps", "capsule", "capsules",
    "syp", "syrup", "susp", "suspension", "elixir", "gel", "cream", "oint", "ointment",
    "drop", "drops", "inj", "injection", "spray", "spr", "lotion", "powder", "sachet",
    "sol", "soln", "solution", "respule", "respules", "inhaler", "rotacap", "rotacaps",
    "mg", "mcg", "ug", "gm", "g", "ml", "iu", "l", "ip", "bp", "usp", "c", "s", "t",
    "u", "pc", "pcs", "unit", "units", "strip", "strips", "vial", "vials",
    "amp", "amps", "bot", "bottle", "bottles",
}

NOISE_WORDS = {"big", "small", "no", "repl", "new", "pack", "mrp", "only"}

_CORP_STOPWORDS = {
    "PVT", "LTD", "PRIVATE", "LIMITED", "INDIA", "PHARMA", "PHARMACEUTICAL",
    "PHARMACEUTICALS", "PHARMACEUTICS", "REMEDIES", "LAB", "LABS", "LABORATORY",
    "LABORATORIES", "HEALTHCARE", "LIFESCIENCES", "LIFESCIENCE", "BIOTECH",
    "MEDITECH", "ENTERPRISE", "ENTERPRISES", "AGENCIES", "AGENCY", "CO", "INC",
    "LLP", "P", "LT", "S", "DIV", "DIVISION", "MARKETING", "MKTG",
}

def _normalize_measurement_ocr(raw):
    """Repair OCR confusions only inside numeric measurement tokens."""
    import re

    s = str(raw or "").lower()
    digit_map = str.maketrans({"i": "1", "l": "1", "o": "0", "q": "0", "d": "0", "b": "8"})
    s = re.sub(r"\b(\d+(?:\.\d+)?)\s*g(?:lvl|ivl|lvi|rn|nn)\b", r"\1gm", s)
    # OCR may split GM or mistake its G for B; the numeric context makes this safe.
    s = re.sub(r"\b([0-9iolqdb]+(?:\.[0-9iolqdb]+)?)\s*[gb]\s*m\b", lambda m: m.group(1).translate(digit_map) + "gm", s)
    s = re.sub(
        r"\b([0-9iolqdb]+(?:\.[0-9iolqdb]+)?)\s*(mcg|mg|gm|ml|iu|g|l)\b",
        lambda m: m.group(1).translate(digit_map) + m.group(2),
        s,
    )
    return re.sub(r"\b(\d+(?:\.\d+)?)\s*m[1li|]\b", r"\1ml", s)


def _med_clean(raw):
    """Normalize a drug description/packing string for tokenizing (idempotent)."""
    import re
    raw = _normalize_measurement_ocr(str(raw or "").lower().replace("'", ""))
    raw = re.sub(r"@.*$", "", raw)
    raw = re.sub(r"\(\s*(?:full|free|repl|scheme|lo|box)\b.*$", "", raw)
    raw = re.sub(r"\s*[\[(]\s*f\s*[\])]\s*$", "", raw)
    raw = raw.replace("+", " plus ")
    raw = re.sub(r"(?<=[a-z])-(?=[a-z])", "", raw)
    raw = re.sub(r"(?<=[a-z])\.?4(?=[a-z])", "a", raw)
    raw = re.sub(r"(\d)\.(\d)", r"\1DOT\2", raw).replace(".", " ").replace("DOT", ".")
    # Normalize ordinary gram units after OCR-specific measurement repair.
    raw = re.sub(r"\b(\d+(?:\.\d+)?)\s*g\b", r"\1gm", raw)
    cleaned = re.sub(r"\(\s*\d+\s*\)", " ", raw)
    cleaned = re.sub(r"\b\d+\s*[*x×]\s*\d+\b", " ", cleaned)
    cleaned = re.sub(r"\b\d+\s*'?\s*s\b", " ", cleaned)
    cleaned = re.sub(r"\b\d+(?:\.\d+)?\s*(?:ml|gm|l|md)\b", " ", cleaned)
    return re.sub(r"[^a-z0-9.]+", " ", cleaned).strip()

def _med_tokens(cleaned):
    """Split a cleaned string into (strengths, words, mods)."""
    import re
    strengths, words, mods = [], [], []
    for tok in cleaned.split():
        if tok in DOSAGE_WORDS or tok in NOISE_WORDS:
            continue
        # A single OCR-confusable digit glued to a long brand token (e.g. ORVEX4)
        # is part of the word, not a separate dosage strength.
        if re.fullmatch(r"[a-z]{4,}[01458]", tok):
            words.append(tok)
            continue
        if re.fullmatch(r"\d+(?:\.\d+)?", tok):
            strengths.append(float(tok))
        else:
            for p in re.findall(r"[a-z]+|\d+(?:\.\d+)?", tok):
                if p in DOSAGE_WORDS or p in NOISE_WORDS:
                    continue
                if re.fullmatch(r"\d+(?:\.\d+)?", p):
                    strengths.append(float(p))
                elif p in NON_STRENGTH_MODIFIERS:
                    mods.append(p)
                else:
                    words.append(p)
    return strengths, words, mods

def _strip_pack_tokens(raw):
    """Remove count/pack suffixes from a medicine description while keeping dosage strengths.

    Examples:
      'SZETALO PLUS 10TAB'    -> 'szetalo plus'
      'DOLO 650 TAB 15'       -> 'dolo 650 tab'
      'AUGMENTIN 625 DUO 10S' -> 'augmentin 625 duo'
      'PAN 40 (15 TAB)'       -> 'pan 40'
      'ATORVA 40 TAB'         -> 'atorva 40 tab'  (keeps 40!)
    """
    s = _normalize_measurement_ocr(str(raw or "").lower().replace("'", ""))
    s = re.sub(r"@.*$", "", s)
    s = re.sub(r"\(\s*(?:full|free|repl|scheme|lo|box)\b.*$", "", s)
    s = re.sub(r"\s*[\[(]\s*f\s*[\])]\s*$", "", s)
    s = s.replace("+", " plus ")
    s = re.sub(r"(?<=[a-z])-(?=[a-z])", "", s)
    s = re.sub(r"(?<=[a-z])\.?4(?=[a-z])", "a", s)
    s = re.sub(r"(\d)\.(\d)", r"\1DOT\2", s).replace(".", " ").replace("DOT", ".")
    s = re.sub(r"\b(\d+(?:\.\d+)?)\s*g(?:lvl|ivl|lvi|rn|nn)\b", r"\1gm", s)
    s = re.sub(r"\b(\d+(?:\.\d+)?)\s*g\b", r"\1gm", s)
    s = re.sub(r"\b(\d+(?:\.\d+)?)\s*m[1li|]\b", r"\1ml", s)
    # Remove parenthesized pack counts like (10), (15 TAB), (1x10)
    s = re.sub(r"\(\s*\d+(?:\s*[*x×]\s*\d+)?\s*(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|t|s|ml|gm|l|md|pcs|pc)?\s*\)", " ", s)
    # Remove matrix packs (1x15, 10*10) and apostrophe counts (15's -> 15s)
    s = re.sub(r"\b\d+\s*[*x×]\s*\d+\b", " ", s)
    s = re.sub(r"\b\d+\s*'?\s*s\b", " ", s)
    # Remove volume/weight/metered-dose tokens handled separately by `vols`
    s = re.sub(r"\b\d+(?:\.\d+)?\s*(?:ml|gm|l|md)\b", " ", s)
    # Remove glued count+unit pack tokens (10TAB, 15TAB, 10T, 10CAP, 2VIAL, ...) — NO space!
    # Requiring no space ensures 'ATORVA 40 TAB' / 'PAN 40 TAB' keep 40/20 as dosage strengths.
    s = re.sub(
        r"\b\d{1,3}(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|t|pc|pcs|unit|units|strip|strips|vial|vials|amp|amps|bot|bottle|bottles)\b",
        " ",
        s,
    )
    # Remove spaced pack counts ONLY when an earlier strength number already exists
    # (e.g. 'AMOXYCLAV 625MG 10 TAB' -> 'amoxyclav 625mg', while 'ATORVA 40 TAB' stays 'atorva 40 tab').
    if len(re.findall(r"\b\d+(?:\.\d+)?\b", s)) >= 2:
        s = re.sub(r"\s+\d{1,3}\s+(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|strip|strips|vial|vials|amp|amps)\s*$", " ", s)
    # Remove pack counts immediately AFTER a dosage word ('TAB 15', 'CAP 10')
    s = re.sub(
        r"\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|strip|strips|vial|vials|amp|amps)\s+\d{1,3}\b",
        " ",
        s,
    )
    return re.sub(r"[^a-z0-9.]+", " ", s).strip()


def _parse_med_strict(desc, packing=""):
    import re
    desc = re.sub(r"@.*$", "", str(desc or ""))
    desc = re.sub(r"\(\s*(?:full|free|repl|scheme|lo|box)\b.*$", "", desc, flags=re.IGNORECASE)
    desc = re.sub(r"\s*[\[(]\s*f\s*[\])]\s*$", "", desc, flags=re.IGNORECASE)
    raw = _normalize_measurement_ocr(f"{desc} {packing or ''}".lower().replace("'", ""))
    raw = raw.replace("+", " plus ")
    raw = re.sub(r"(?<=[a-z])-(?=[a-z])", "", raw)
    raw = re.sub(r"(?<=[a-z])\.?4(?=[a-z])", "a", raw)
    raw = re.sub(r"(\d)\.(\d)", r"\1DOT\2", raw).replace(".", " ").replace("DOT", ".")
    raw = re.sub(r"\b(\d+(?:\.\d+)?)\s*g\b", r"\1gm", raw)
    vols = sorted(set(f"{float(m.group(1)):g}{m.group(2).lower()}" for m in re.finditer(r"\b(\d+(?:\.\d+)?)\s*(ml|gm|l)\b", raw)))
    units = sorted(set(("mcg" if m.group(2).lower() in ("ug", "microgram") else ("gm" if m.group(2).lower() == "g" else m.group(2).lower())) for m in re.finditer(r"\b(\d+(?:\.\d+)?)\s*(mcg|ug|microgram|mg|gm|g|ml|iu|l)\b", raw)))
    cleaned = _med_clean(f"{desc} {packing or ''}")
    strengths, words, mods = _med_tokens(cleaned)
    # Pack sizes live in `packing` ("15 TAB", "10T") and are also written into descriptions
    # ("...10TAB", "...TAB 15", "...10S"). Strip pack tokens so `desc_strengths` holds ONLY
    # true dosage strengths (e.g. 650 in DOLO 650, 40 in ATORVA 40, [] in SZETALO PLUS 10TAB).
    desc_strengths, _dw, _dm = _med_tokens(_strip_pack_tokens(desc))
    return {
        "strengths": sorted(set(strengths)),
        "desc_strengths": sorted(set(desc_strengths)),
        "vols": vols,
        "units": units,
        "form": _extract_dosage_form(desc, packing),
        "words": sorted(set(words)),
        "words_ordered": words,
        "mods": sorted(set(mods)),
    }

def medicine_variant_signature(desc, packing=""):
    """Return explicit modifiers, dosage form, and non-leading variant words."""
    parsed = _parse_med_strict(desc, packing)
    return (
        tuple(parsed.get("mods") or ()),
        str(parsed.get("form") or ""),
        tuple((parsed.get("words_ordered") or [])[1:]),
    )


def _words_close(w1, w2):
    if w1 == w2:
        return True
    if len(w1) >= 5 and len(w2) >= 5 and (w1.startswith(w2) or w2.startswith(w1)):
        return True
    # Allow 1-character spelling difference on >=5-char brand names (e.g. ROGAN vs ROGHAN)
    if len(w1) >= 5 and len(w2) >= 5 and abs(len(w1) - len(w2)) <= 1:
        i = j = diffs = 0
        while i < len(w1) and j < len(w2):
            if w1[i] == w2[j]:
                i += 1; j += 1
            else:
                diffs += 1
                if diffs > 1:
                    return False
                if len(w1) > len(w2):
                    i += 1
                elif len(w2) > len(w1):
                    j += 1
                else:
                    i += 1; j += 1
        return True
    return False

def _strengths_compatible(a, b):
    """True when two parses have identical dosage strengths (ignoring pack counts)."""
    if a["strengths"] == b["strengths"]:
        return True
    da = a.get("desc_strengths")
    db = b.get("desc_strengths")
    if da is not None and db is not None:
        return da == db
    return False

def _forms_compatible(fa, fb):
    """True unless two explicit dosage forms clearly conflict (e.g. TAB vs INJ, TAB vs ELIXIR)."""
    if not fa or not fb or fa == fb:
        return True
    # 'liquid_or_inj' (from bare '2ML'/'10ML' packing) is compatible with liquid/injection/drops, NEVER tablet/capsule/topical.
    if fa == "liquid_or_inj":
        return fb in ("liquid", "injection", "drops", "spray")
    if fb == "liquid_or_inj":
        return fa in ("liquid", "injection", "drops", "spray")
    return False

def item_matches_strictly(csv_desc, csv_packing, samarth_desc, samarth_packing=""):
    if not str(samarth_desc or "").strip():
        return False
    a = _parse_med_strict(csv_desc, csv_packing)
    b = _parse_med_strict(samarth_desc, samarth_packing)
    if not _strengths_compatible(a, b):
        return False
    if a["mods"] != b["mods"]:
        return False
    if not _forms_compatible(a.get("form", ""), b.get("form", "")):
        return False
    # A volume/weight on only one side is incomplete evidence, not permission to
    # treat an unknown pack as the same size (e.g. 200 ML vs an unreadable pack).
    if (a["vols"] or b["vols"]) and a["vols"] != b["vols"]:
        return False
    # Never match a solid tablet/capsule against a liquid/injectable volume (e.g. 20 Tab vs 2ML).
    if a.get("form") in ("tablet", "capsule") and any(v.endswith(("ml", "l")) for v in b["vols"]):
        return False
    if b.get("form") in ("tablet", "capsule") and any(v.endswith(("ml", "l")) for v in a["vols"]):
        return False
    if a["units"] and b["units"] and a["units"] != b["units"]:
        return False
    if not a["words"] or not b["words"]:
        return False
    if a["words"] == b["words"]:
        return True
    # Smart brand match when strengths/mods/vols/units already match strictly.
    # Require EVERY word to match 1-to-1 via _words_close so extra variant words
    # (e.g. 'SHELCAL 500' vs 'SHELCAL OS 500MG', 'CROCIN ADVANCE' vs 'CROCIN COLD & FMAX')
    # are NEVER silently ignored.
    if len(a["words_ordered"]) == len(b["words_ordered"]):
        if all(_words_close(aw, bw) for aw, bw in zip(a["words_ordered"], b["words_ordered"])):
            return True
    return False

def _norm_company_tokens(name):
    import re
    cleaned = re.sub(r"\([^)]*\)", " ", str(name or "").upper())
    raw_words = [w for w in re.split(r"[^A-Za-z0-9]+", cleaned) if w]
    filtered = [w for w in raw_words if w not in _CORP_STOPWORDS]
    return filtered or raw_words

def _collapse_doubles(s):
    import re
    return re.sub(r"([A-Z0-9])\1+", r"\1", str(s or "").upper())

def _company_matches_smart(target_name, samarth_name):
    t_toks = _norm_company_tokens(target_name)
    s_toks = _norm_company_tokens(samarth_name)
    if not t_toks or not s_toks:
        return False
    t0, s0 = t_toks[0], s_toks[0]
    tc, sc = _collapse_doubles(t0), _collapse_doubles(s0)
    if t0 == s0 or tc == sc:
        return True
    if len(t0) >= 4 and len(s0) >= 4 and (t0.startswith(s0) or s0.startswith(t0)):
        return True
    if len(tc) >= 3 and len(sc) >= 3 and (tc.startswith(sc) or sc.startswith(tc)):
        return True
    # Also match joined tokens (e.g. "DR. JAIN'S" -> "DRJAIN" vs "DR JAIN")
    t_join = _collapse_doubles("".join(t_toks[:2]))
    s_join = _collapse_doubles("".join(s_toks[:2]))
    if len(t_join) >= 4 and len(s_join) >= 4 and (t_join.startswith(s_join[:4]) or s_join.startswith(t_join[:4])):
        return True
    return False

def gen_company_code(name, max_len=4):
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    letters = "".join(ch for ch in str(name).upper() if "A" <= ch <= "Z")
    prefix = (letters[:2] or "CO").ljust(2, "X")
    tail_len = max(1, min(max_len, 4) - len(prefix))
    return (prefix + "".join(random.choice(chars) for _ in range(tail_len)))[:max_len]

def is_proper_company_name(name):
    s = str(name or "").strip()
    if len(s) < 2:
        return False
    # Reject cryptic abbreviations with dots and no spaces like "CLTD.L"
    if "." in s and " " not in s and len(s) <= 8:
        return False
    return True

def _norm_bill(s):
    return re.sub(r"[^A-Z0-9]", "", str(s or "").upper())

def _norm_grid_key(value):
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())

def _norm_item_key(s):
    return re.sub(r"[^A-Z0-9]", "", str(s or "").upper())

def _pack_num_tokens(val):
    return sorted(set(re.findall(r"\d+(?:\.\d+)?", str(val or ""))))

def _as_mrp(v):
    try:
        x = float(v or 0)
    except (TypeError, ValueError):
        return 0.0
    return x if x > 0 else 0.0


def _item_lookup_failure(search_completed, search_failed):
    """A missing item is authoritative only when searches completed without UI/read failures."""
    return not search_completed or search_failed

def _brand_plausible(parsed, cand_desc):
    """Cheap pre-filter before loading a list row: same brand core and same modifiers."""
    if not str(cand_desc or "").strip():
        return False
    b = _parse_med_strict(cand_desc, "")
    if not parsed["words"] or not b["words"]:
        return False
    if parsed["mods"] != b["mods"]:
        return False
    if parsed["words"] == b["words"]:
        return True
    return len(parsed["words"]) == len(b["words"]) and _words_close(parsed["words_ordered"][0], b["words_ordered"][0])

def _unmapped_row_match_score(it, row):
    """Score how well a plan item matches one unmapped grid row (OCR-tolerant)."""
    from difflib import SequenceMatcher
    d = str(it.get("description") or "").strip()
    pk = str(it.get("packing") or "").strip()
    ud = str(row.get("supp_desc") or "").strip()
    upk = str(row.get("supp_pack") or "").strip()
    dn, udn = _norm_grid_key(d), _norm_grid_key(ud)
    pkn, upkn = _norm_grid_key(pk), _norm_grid_key(upk)
    sc = _norm_grid_key(it.get("supplier_item_code"))
    rc = _norm_grid_key(row.get("supp_code"))
    score = 0
    # 1) Supplier item code is exact and fastest.
    if sc and rc and (sc == rc or sc.lstrip("0") == rc.lstrip("0")):
        return 100 + (10 if (pkn and upkn and (pkn == upkn or pkn in upkn or upkn in pkn)) else 0)
    # Never match conflicting dosage forms (e.g. "TEST40 cap" vs "TEST40 01 TAB")
    # or conflicting pack volumes/weights (e.g. 200 ML vs 100 ML, 10 GM vs 20 GM).
    a_p = _parse_med_strict(ud, upk)
    b_p = _parse_med_strict(d, pk)
    if not _forms_compatible(a_p.get("form", ""), b_p.get("form", "")):
        return 0
    if a_p["vols"] and b_p["vols"] and a_p["vols"] != b_p["vols"]:
        return 0
    if a_p["units"] and b_p["units"] and not (set(a_p["units"]) & set(b_p["units"])):
        return 0
    # Reject conflicting brand words (e.g. NOVATEST ALPHA vs BETA, VERITEST ALPHA vs BETA)
    # while allowing right-edge grid truncation only on the last visible word.
    a_wo, b_wo = a_p.get("words_ordered") or [], b_p.get("words_ordered") or []
    if a_wo and b_wo:
        if len(a_wo) > len(b_wo):
            return 0
        for i, (aw, bw) in enumerate(zip(a_wo, b_wo)):
            if _words_close(aw, bw):
                continue
            if i == len(a_wo) - 1 and len(aw) >= 3 and bw.startswith(aw):
                continue
            return 0
    a_ds, b_ds = a_p.get("desc_strengths") or [], b_p.get("desc_strengths") or []
    if a_ds and b_ds and a_ds != b_ds:
        return 0
    ratio = SequenceMatcher(None, udn[:28], dn[:28]).ratio() if (dn and udn) else 0.0
    if ud and item_matches_strictly(ud, upk, d, pk):
        score = 90 + int(ratio * 10)
    elif dn and udn and dn[:6] == udn[:6]:
        score = 75 + int(ratio * 10)
    elif dn and udn and dn[:5] == udn[:5]:
        score = 60 + int(ratio * 10)
    elif dn and udn and ratio >= 0.72:
        score = int(ratio * 70)
    # Packing breaks ties between similar strengths/packs.
    if score > 0 and pkn and upkn and (pkn == upkn or pkn in upkn or upkn in pkn):
        score += 10
    return score

def _plan_item_matches_unmapped(it, unmapped_rows):
    for row in (unmapped_rows or []):
        if isinstance(row, dict) and _unmapped_row_match_score(it, row) >= 55:
            return True
    return False

def _row_needs_remap(row, plan_item):
    """Return True if an already-mapped Map Items row clearly picked the wrong medicine."""
    if not row or row.get("unmapped") or not plan_item:
        return False
    our_desc = str(row.get("our_desc") or "").strip()
    if not our_desc:
        return False
    s_desc = str(plan_item.get("description") or "").strip()
    s_pack = str(plan_item.get("packing") or "").strip()
    o_pack = str(row.get("our_pack") or "").strip()
    t_code = str(plan_item.get("samarth_code") or plan_item.get("cached_samarth_code") or "").strip().lstrip("0")
    o_code = re.sub(r"[^0-9]", "", str(row.get("our_code") or "")).lstrip("0")
    if t_code and o_code and t_code == o_code:
        return False
    use_pack = s_pack if o_pack else ""
    if item_matches_strictly(s_desc, use_pack, our_desc, o_pack):
        return False
    a = _parse_med_strict(s_desc, use_pack)
    b = _parse_med_strict(our_desc, o_pack)
    if not a["words"] or not b["words"]:
        return False
    # Conflicting modifiers (KETOROL DT vs SP), conflicting strengths, or clearly different brand.
    if a["mods"] != b["mods"] or not _strengths_compatible(a, b):
        return True
    from difflib import SequenceMatcher
    return SequenceMatcher(None, a["words_ordered"][0], b["words_ordered"][0]).ratio() < 0.72

def _map_dialog_queries(supp_desc):
    """Brand/strength search queries for the Manual Map dialog's search box."""
    parsed = _parse_med_strict(supp_desc, "")
    words_ord = [w.upper() for w in parsed["words_ordered"]]
    q = []
    if words_ord and parsed["strengths"]:
        q.append(f"{words_ord[0][:5]}%{parsed['strengths'][0]:g}")
    q.append(" ".join(w.upper() for w in parsed["words"][:2]).strip() or str(supp_desc or "").strip()[:20])
    if len(words_ord) >= 2:
        q.append(f"{words_ord[0][:4]}%{words_ord[1][:4]}")
        q.append(f"{words_ord[0][:3]}%{words_ord[-1][:4]}")
    if words_ord:
        q.append(words_ord[0])
    seen = set()
    return [x for x in q if x and not (x in seen or seen.add(x))]
