"""Aggiorna l'Excel dei codici Mexal e lo sincronizza con products.json.

Uso (dalla cartella CiliegioShop):
    python aggiorna_codici_mexal.py            rigenera l'Excel (non perde nulla di quello che hai scritto)
    python aggiorna_codici_mexal.py --importa  copia dall'Excel a products.json

L'UNICO foglio da modificare e' "Codici Mexal" (cartella CiliegioShop, file "Codici Mexal Siena Wine.xlsx"):
una riga per codice Mexal, con le colonne dell'esportazione (Codice, Descrizione, UM, EAN, Natura, Gruppo) piu',
per i codici che sono nello shop (colonna "Nello shop" = si), le colonne da compilare:
    Disponibile (si/no) | Prezzo EUR | IVA % | Nome inglese (shop) | Italiano | Deutsch | Francais | Espanol
SCHEDE TECNICHE DEI PRODOTTI (TUTTI, non solo vini): il foglio "Schede prodotti" (una riga per ogni codice dello shop, come "Codici Mexal"; il foglio "Produttore" ha i dati dell'azienda
e il codice ICQRF) e' il secondo foglio da modificare: annata, grado alcolico, uvaggio, ingredienti nelle 5 lingue, valori
nutrizionali, imballaggi, note IT/EN. Con --importa genera schede.json (letto dallo shop per il popup "Scheda tecnica").
Una riga senza ingredienti e senza valori nutrizionali non produce nessuna scheda (il pulsante non compare).
I fogli "Abbinamento shop" e "Nomi per lingua" sono solo una vista: li riscrive lo script a ogni esecuzione,
leggendo "Codici Mexal". Non vanno modificati.

Legge:   Export prodotti mexal.xlsx (esportato da Mexal) e products.json (campo "mexal" di ogni prodotto: i
         codici Mexal si assegnano a mano nel file products.json).
Importa: Ordine -> "sort" (l'omaggio 5_gift non si tocca), Disponibile -> "available", Prezzo -> "price" (l'omaggio resta 0), IVA -> "vat", Nome inglese -> "name",
         traduzioni -> "names". Nome inglese, ordini, mail interne, CSV Mexal e CRM usano l'inglese.
La descrizione del foglio Codici Mexal ha la precedenza sull'esportazione: se la cambi a mano non viene sovrascritta
(lo script segnala le differenze, cosi' sai dove Mexal e' ancora indietro). Descrizioni e codici finiscono in
netlify/functions/mexal-codes.json (usato dal generatore dei CSV).
"""
import json
import os
import sys

import openpyxl
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

HERE = os.path.dirname(os.path.abspath(__file__))
EXPORT = os.path.join(HERE, "Export prodotti mexal.xlsx")
PRODUCTS = os.path.join(HERE, "products.json")
CODES_JSON = os.path.join(HERE, "netlify", "functions", "mexal-codes.json")
OUT = os.path.join(HERE, "Codici Mexal Siena Wine.xlsx")

LINGUE = (("it", "Italiano"), ("de", "Deutsch"), ("fr", "Français"), ("es", "Español"))
H_EXPORT = ["Codice", "Descrizione", "UM", "Cod. alternativo (EAN)", "Natura", "Gruppo merceologico"]
H_BASE = ["Codice", "Descrizione", "UM", "Ordine", "Cod. alternativo (EAN)", "Natura", "Gruppo merceologico"]
H_SHOP = ["Nello shop", "Disponibile", "Prezzo EUR", "IVA %", "Nome inglese (shop)"] + [h for _, h in LINGUE]
H_MASTER = H_BASE + H_SHOP
YELLOW = PatternFill("solid", fgColor="FFF2CC")
GRAY = PatternFill("solid", fgColor="EDEDED")
GOLD = PatternFill("solid", fgColor="D4AF37")


def leggi_export():
    wb = openpyxl.load_workbook(EXPORT, read_only=True)
    ws = wb.worksheets[0]
    ws.reset_dimensions()
    rows = list(ws.iter_rows(values_only=True))
    # la prima colonna dell'export e' vuota: l'intestazione "Codice" e' nella seconda
    start = next(i for i, r in enumerate(rows) if r and "Codice" in [str(x) for x in r if x])
    head = [str(x) if x is not None else "" for x in rows[start]]
    ci = head.index("Codice")
    out = []
    for r in rows[start + 1:]:
        if r[ci] is None:
            continue
        g = lambda name: ("" if r[head.index(name)] is None else str(r[head.index(name)]).strip())
        out.append([str(r[ci]).strip(), g("Descrizione"), g("Um"), g("Cod.alternativo"), g("Natura"),
                    g("Gruppo merceologico")])
    return out


# ---- lettura dell'Excel -------------------------------------------------------------------------------------

def _righe(nome_foglio):
    if not os.path.exists(OUT):
        return None, []
    wb = openpyxl.load_workbook(OUT, read_only=True)
    if nome_foglio not in wb.sheetnames:
        return None, []
    ws = wb[nome_foglio]
    ws.reset_dimensions()
    rows = list(ws.iter_rows(values_only=True))
    return (list(rows[0]) if rows else None), rows[1:]


def _s(v):
    return "" if v is None else " ".join(str(v).split())


def _si_no(v, etichetta):
    t = _s(v).lower()
    if t == "":
        return None
    if t in ("si", "sì", "yes", "true", "1", "vero"):
        return True
    if t in ("no", "false", "0", "falso"):
        return False
    print(f"ATTENZIONE: Disponibile non valido per {etichetta}: {v!r} (ignorato, usa si o no)")
    return None


def _num(v, etichetta, campo):
    t = _s(v).replace(",", ".").replace("%", "").replace("EUR", "").replace("€", "")
    if t == "":
        return None
    try:
        return float(t)
    except ValueError:
        print(f"ATTENZIONE: {campo} non valido per {etichetta}: {v!r} (ignorato)")
        return None


def ordine_txt(v):
    return "" if v is None else f"{int(v):02d}"


def leggi_master():
    """Foglio 'Codici Mexal' dell'Excel esistente: {codice: {campi}}. I campi shop sono None se la cella e' vuota
    o se il foglio e' ancora nel vecchio formato (senza colonne shop)."""
    head, rows = _righe("Codici Mexal")
    out = {}
    if not head or "Codice" not in head:
        return out
    col = {h: head.index(h) for h in H_MASTER if h in head}
    for r in rows:
        if r[0] is None:
            continue
        g = lambda h: r[col[h]] if h in col and len(r) > col[h] else None
        code = _s(g("Codice"))
        etichetta = f"codice {code}"
        out[code] = {
            "ordine": _num(g("Ordine"), etichetta, "Ordine"),
            "desc": _s(g("Descrizione")), "um": _s(g("UM")), "ean": _s(g("Cod. alternativo (EAN)")),
            "natura": _s(g("Natura")), "gruppo": _s(g("Gruppo merceologico")),
            "disp": _si_no(g("Disponibile"), etichetta),
            "prezzo": _num(g("Prezzo EUR"), etichetta, "Prezzo"), "iva": _num(g("IVA %"), etichetta, "IVA"),
            "name": _s(g("Nome inglese (shop)")) or None,
            "names": {c: (_s(g(h)) or None) for c, h in LINGUE},
            "ha_colonne_shop": "Disponibile" in col,
        }
    return out


def leggi_vecchi_fogli(prods):
    """Migrazione dal vecchio formato: valori scritti a mano nei fogli 'Abbinamento shop' e 'Nomi per lingua',
    riportati per CODICE (si usa il prodotto non 'omaggio' di ogni codice)."""
    out = {}
    id2code = {str(p["id"]): p.get("mexal") for p in prods}
    head, rows = _righe("Abbinamento shop")
    if head and "ID shop" in head:
        def c(h):
            return head.index(h) if h in head else None
        ip = c("Prezzo EUR (da compilare)") if c("Prezzo EUR (da compilare)") is not None else c("Prezzo EUR")
        for r in rows:
            pid = _s(r[0])
            if not pid or pid.endswith("_gift") or not id2code.get(pid):
                continue
            d = out.setdefault(id2code[pid], {"names": {}})
            et = f"id {pid}"
            if c("Disponibile") is not None:
                d["disp"] = _si_no(r[c("Disponibile")], et)
            if ip is not None:
                d["prezzo"] = _num(r[ip], et, "Prezzo")
            if c("IVA % (da compilare)") is not None:
                d["iva"] = _num(r[c("IVA % (da compilare)")], et, "IVA")
            if c("Nome nello shop") is not None:
                d["name"] = _s(r[c("Nome nello shop")]) or None
    head, rows = _righe("Nomi per lingua")
    if head and "ID shop" in head:
        for r in rows:
            pid = _s(r[0])
            if not pid or pid.endswith("_gift") or not id2code.get(pid):
                continue
            d = out.setdefault(id2code[pid], {"names": {}})
            if "Nome inglese (shop)" in head and _s(r[head.index("Nome inglese (shop)")]):
                d["name"] = _s(r[head.index("Nome inglese (shop)")])
            for code, h in LINGUE:
                if h in head and _s(r[head.index(h)]):
                    d["names"][code] = _s(r[head.index(h)])
    return out


def principale(prods):
    """{codice Mexal: prodotto dello shop 'principale'} (non omaggio)."""
    out = {}
    for p in prods:
        if p.get("mexal") and not str(p["id"]).endswith("_gift") and p["mexal"] not in out:
            out[p["mexal"]] = p
    return out


def valori_shop(code, p, master, vecchi):
    """Valori finali dei campi shop per un codice: cella dell'Excel > vecchi fogli > products.json."""
    m = master.get(code, {})
    v = vecchi.get(code, {"names": {}})

    def pick(campo, default):
        for fonte in (m.get(campo), v.get(campo)):
            if fonte is not None:
                return fonte
        return default

    names = {}
    for c, _ in LINGUE:
        names[c] = m.get("names", {}).get(c) or v["names"].get(c) or (p.get("names") or {}).get(c) or ""
    return {"disp": pick("disp", p.get("available", True)), "prezzo": pick("prezzo", float(p["price"])),
            "iva": pick("iva", p.get("vat")), "name": pick("name", p["name"]), "names": names}


# ---- scrittura -----------------------------------------------------------------------------------------------

def scrivi_codes_json(descrizioni):
    with open(CODES_JSON, "w", encoding="utf-8", newline="\n") as f:
        json.dump(descrizioni, f, ensure_ascii=False, indent=1, sort_keys=True)


def salva_products(prods):
    raw = open(PRODUCTS, encoding="utf-8", newline="").read()
    out = json.dumps(prods, ensure_ascii=False, indent=2)
    if raw.endswith("\n"):
        out += "\n"
    with open(PRODUCTS, "w", encoding="utf-8", newline="") as f:
        f.write(out)


def num_fmt(x):
    if x is None or x == "":
        return ""
    return int(x) if float(x).is_integer() else x


def importa():
    master = leggi_master()
    prods = json.load(open(PRODUCTS, encoding="utf-8"))
    if not master or not any(m["ha_colonne_shop"] for m in master.values()):
        sys.exit("Il foglio 'Codici Mexal' di " + OUT + " non ha ancora le colonne shop: lancia prima "
                 "'python aggiorna_codici_mexal.py' (senza opzioni) per rigenerarlo.")
    c_disp, c_prezzo, c_nome, c_iva, c_nomi, c_ord = [], [], [], [], [], []
    for p in prods:
        pid = str(p["id"])
        gift = pid.endswith("_gift")
        m = master.get(p.get("mexal"))
        if not m or not m["ha_colonne_shop"]:
            continue
        if m["iva"] is not None:
            if not (0 <= m["iva"] <= 30):
                sys.exit(f"Aliquota fuori range per il codice {p['mexal']}: {m['iva']}")
            nuovo = num_fmt(m["iva"])
            if p.get("vat") != nuovo:
                c_iva.append(f"{pid} {p['name']}: IVA {p.get('vat', '(nessuna)')} -> {nuovo}")
            p["vat"] = nuovo
        if m["disp"] is not None and p.get("available", True) != m["disp"]:
            c_disp.append(f"{pid} {p['name']}: {'disponibile' if m['disp'] else 'NON disponibile'}")
            p["available"] = m["disp"]
        if m["prezzo"] is not None and not gift and abs(float(p["price"]) - m["prezzo"]) > 1e-9:
            if m["prezzo"] <= 0:
                sys.exit(f"Prezzo non valido per {pid} ({p['name']}): {m['prezzo']}")
            vecchio = float(p["price"])
            nota = "  <-- VARIAZIONE OLTRE IL 50%, controllare" if vecchio > 0 and abs(m["prezzo"] - vecchio) / vecchio > 0.5 else ""
            c_prezzo.append(f"{pid} {p['name']}: {vecchio:.2f} -> {m['prezzo']:.2f} EUR{nota}")
            p["price"] = float(m["prezzo"])
        if not gift and m["ordine"] is not None:
            nuovo = int(m["ordine"])
            if p.get("sort") != nuovo:
                c_ord.append(f"{pid} {p['name']}: ordine {p.get('sort')} -> {nuovo}")
            p["sort"] = nuovo
        if m["name"] and p["name"] != m["name"]:
            c_nome.append(f"{pid} nome inglese: {p['name']} -> {m['name']}")
            p["name"] = m["name"]
        old_names = p.get("names") or {}
        new_names = {c: (m["names"].get(c) or p["name"]) for c, _ in LINGUE}
        for c, _ in LINGUE:
            if old_names.get(c) != new_names[c]:
                c_nomi.append(f"{pid} [{c}] {old_names.get(c, '(nessuno)')} -> {new_names[c]}")
        p["names"] = new_names
    salva_products(prods)
    riservati = {p.get("sort") for p in prods if str(p["id"]).endswith("_gift")}
    visti = {}
    for p in prods:
        if str(p["id"]).endswith("_gift") or p.get("sort") is None:
            continue
        if p["sort"] in riservati or p["sort"] in visti:
            print(f"ATTENZIONE: ordine {p['sort']} duplicato o riservato a un omaggio: {p['id']} {p['name']}"
                  + (f" e {visti[p['sort']]}" if p["sort"] in visti else ""))
        visti[p["sort"]] = f"{p['id']} {p['name']}"
    for titolo, lista in (("Ordine", c_ord), ("IVA", c_iva), ("Disponibilita'", c_disp), ("Prezzi", c_prezzo),
                          ("Nomi inglesi", c_nome), ("Nomi tradotti", c_nomi)):
        print(f"{titolo}: {len(lista)} cambiamenti")
        for x in lista:
            print(" -", x)
    senza = [f"{p['id']} {p['name']}" for p in prods if "vat" not in p]
    if senza:
        print("Ancora senza aliquota:")
        for x in senza:
            print(" -", x)
    importa_schede(prods, master)
    print("\nproducts.json aggiornato (in locale). Per pubblicare nello shop serve commit + push.")


# ---- schede tecniche vini (foglio 'Schede vini' -> schede.json) --------------------------------------------------

SCHEDE_JSON = os.path.join(HERE, "schede.json")
LANG5 = (("it", "IT"), ("en", "EN"), ("de", "DE"), ("fr", "FR"), ("es", "ES"))
NUT = (("kcal", "Energia kcal"), ("kj", "Energia kJ"), ("fat", "Grassi g"), ("sat", "di cui saturi g"),
       ("mono", "monoinsaturi g"), ("poly", "polinsaturi g"), ("carb", "Carboidrati g"), ("sugars", "di cui zuccheri g"),
       ("polyols", "polioli g"), ("starch", "amido g"), ("fiber", "Fibre g"), ("protein", "Proteine g"),
       ("salt", "Sale g"), ("vitamins", "Vitamine e sali minerali g"))
# (chiave, intestazione, larghezza, a capo)
# Le prime 7 colonne (grigie) ricalcano il foglio "Codici Mexal" e le riscrive lo script; il resto si compila a mano.
GRIGIE = ("code", "desc", "name", "ordine", "ean", "cat", "disp")
SCHEDE_FIELDS = (
    [("code", "Codice Mexal", 12, False), ("desc", "Descrizione Mexal", 40, False), ("name", "Prodotto (shop)", 36, False),
     ("ordine", "Ordine", 8, False), ("ean", "EAN (da Mexal)", 15, False), ("cat", "Categoria shop", 13, False),
     ("disp", "Disponibile", 11, False),
     ("vintage", "Annata", 8, False),
     ("abv", "Grado alcolico % vol (solo vini/liquori/birra)", 13, False), ("geo", "Denominazione / IGT", 30, False),
     ("grapes", "Uvaggio (solo vini)", 32, False),
     ("color", "Colore (BIANCO / ROSSO / ROSATO / AMBRATO)", 14, False), ("vol", "Formato ml", 9, False),
     ("wt", "Peso netto g", 9, False), ("sku", "SKU", 22, False), ("origin", "Provenienza", 11, False),
     ("grown", "Paese di coltivazione", 12, False), ("milled", "Paese di molitura", 12, False),
     ("maker", "Produttore (solo se diverso da Il Ciliegio)", 34, True),
     ("allerg", "Contiene allergeni (separati da virgola)", 24, True), ("tracce", "Puo' contenere tracce di (separati da virgola)", 24, True),
     ("nutper", "Valori nutrizionali riferiti a (100 ml o 100 g)", 14, False)]
    + [("ing_" + c, "Ingredienti " + L, 46, True) for c, L in LANG5]
    + [("n_" + k, "Per 100 ml/g: " + h, 11, False) for k, h in NUT]
    + [("pk_" + c, "Imballaggi " + L, 40, True) for c, L in LANG5]
    + [("note_it", "Note IT", 40, True), ("note_en", "Note EN", 40, True), ("source", "Link etichetta", 30, False)])
# intestazioni usate prima del 11/12/26: l'Excel gia' compilato si legge ancora
ALIAS_INTESTAZIONI = {"Per 100 ml/g: " + h: "Per 100 ml: " + h for _, h in NUT}
ALIAS_INTESTAZIONI["Grado alcolico % vol (solo vini/liquori/birra)"] = "Grado alcolico % vol"
ALIAS_INTESTAZIONI["Uvaggio (solo vini)"] = "Uvaggio"
ALLERGENI_NOTI = ("glutine", "latte", "uova", "soia", "senape", "sesamo", "arachidi", "frutta a guscio", "mandorle",
                  "nocciole", "noci", "solfiti", "sedano", "pesce", "crostacei", "molluschi", "lupini")
CAT_LIQUIDE = ("WINE", "SPARKLING", "DISTILLATES", "BEER", "EVO OIL")
CAT_ALCOL = ("WINE", "SPARKLING", "DISTILLATES", "BEER")
H_PRODUTTORE = (("name", "Ragione sociale"), ("address", "Indirizzo"), ("city", "Citta'"), ("country", "Paese"),
                ("phone", "Telefono"), ("email", "Email"), ("icqrf", "Codice ICQRF"))
ALLERGENI = {
    "it": "solfiti|uova|latte|lisozima|caseina", "en": "sulphites|sulfites|eggs?|milk|lysozyme|casein",
    "de": "sulfite|eier|milch|lysozym|kasein", "fr": "sulfites|oeufs|œufs|lait|lysozyme|caséine",
    "es": "sulfitos|huevos?|leche|lisozima|caseína"}


def _vintage(*testi):
    import re
    for t in testi:
        m = re.search(r"\b(19|20)\d{2}\b", t or "")
        if m:
            return m.group(0)
    return ""


def _decimale(v):
    """'13,5%' -> '13.5'; '63,10' -> '63.1'; vuoto -> ''. Se non e' un numero ritorna None."""
    t = _s(v).replace(",", ".").replace("%", "").replace("vol", "").replace("g", "").strip()
    if t == "":
        return ""
    try:
        f = float(t)
    except ValueError:
        return None
    return str(int(f)) if f.is_integer() else repr(round(f, 4))


def _grassetto(testo, lang):
    import re
    if "**" in testo:
        return testo
    return re.sub(r"(?i)\b(" + ALLERGENI[lang] + r")\b", lambda m: "**" + m.group(0) + "**", testo)


def _pk_testo(lista):
    return "\n".join(" | ".join([x.get("code", ""), x.get("item", ""), x.get("type", ""), x.get("use", "")]) for x in lista or [])


def _pk_lista(testo):
    out = []
    for riga in _s_righe(testo):
        p = [x.strip() for x in riga.split("|")]
        p += [""] * (4 - len(p))
        out.append({"code": p[0], "item": p[1], "type": p[2], "use": p[3]})
    return out


def _s_righe(v):
    return [r.strip() for r in str(v or "").replace("\r", "").split("\n") if r.strip()]


def schede_esistenti():
    try:
        return json.load(open(SCHEDE_JSON, encoding="utf-8"))
    except (OSError, ValueError):
        return {"producer": {}, "products": {}}


def codici_scheda(prods, codici):
    """[(codice Mexal, prodotto principale)] di TUTTI i prodotti dello shop, nell'ordine del foglio "Codici Mexal"."""
    princ = principale(prods)
    return [(c, princ[c]) for c in codici if c in princ]


def formato_da_descrizione(desc):
    """Seme per Formato ml / Peso netto g dalla descrizione Mexal ('500 ML', 'ML 500', 'LT 3', '500 GR', 'KG 1').
    Prima la forma 'UNITA numero' (cosi' '2026 LT 1' non diventa 2026 litri), poi 'numero UNITA'."""
    import re
    t = (desc or "").upper().replace(",", ".")
    N = r"(\d+(?:\.\d+)?)"
    for unita, molt, ml in (("ML", 1, True), ("LT", 1000, True), ("GR", 1, False), ("G", 1, False), ("KG", 1000, False)):
        for rx in (r"\b" + unita + r"\.?\s*" + N + r"\b", r"\b" + N + r"\s*" + unita + r"\b"):
            m = re.search(rx, t)
            if m:
                v = str(int(round(float(m.group(1)) * molt)))
                return (v, "") if ml else ("", v)
    return "", ""


def leggi_foglio_schede():
    head, rows = _righe("Schede prodotti")
    if not head:
        head, rows = _righe("Schede vini")   # nome vecchio (fino al 10/12/26)
    out = {}
    if not head:
        return out
    idx = {h: i for i, h in enumerate(head) if h}
    for r in rows:
        if r[0] is None or not _s(r[0]):
            continue
        d = {}
        for key, h, _, wrap in SCHEDE_FIELDS:
            h = h if h in idx else ALIAS_INTESTAZIONI.get(h, h)
            v = r[idx[h]] if h in idx and len(r) > idx[h] else None
            d[key] = ("\n".join(_s_righe(v)) if wrap else _s(v))
        out[_s(r[0])] = d
    return out


def leggi_foglio_produttore():
    head, rows = _righe("Produttore")
    return {h: _s(r[1]) for r in rows if r and r[0] for h in [r[0]]} if head else {}


def riga_schede(code, p, ean, foglio, sch, desc="", ordine="", disp=True):
    """Riga del foglio per un codice: dal foglio se c'e' gia', altrimenti seminata da schede.json (prima volta)."""
    cat = p.get("category", "")
    base = {"desc": desc, "ordine": ordine, "cat": cat, "disp": "si" if disp else "no"}
    if code in foglio:
        d = dict(foglio[code])
        d["name"] = p["name"]
        d["ean"] = ean
        d.update(base)
        if not d.get("nutper"):
            d["nutper"] = "100 ml" if cat in CAT_LIQUIDE else "100 g"
        if not d.get("vol") and not d.get("wt"):
            d["vol"], d["wt"] = formato_da_descrizione(desc or p["name"])
        return d
    rec = (sch.get("products") or {}).get(str(p["id"])) or {}
    d = {k: "" for k, *_ in SCHEDE_FIELDS}
    d.update({"code": code, "name": p["name"], "ean": ean or rec.get("ean", ""), "sku": rec.get("sku", ""),
              "vintage": rec.get("vintage") or _vintage(p["name"]), "abv": rec.get("abv", ""),
              "geo": rec.get("geo", ""), "grapes": rec.get("grapes", ""), "color": rec.get("color", ""),
              "vol": str(rec.get("volume_ml", "")), "origin": rec.get("origin", ""), "source": rec.get("source", ""),
              "note_it": (rec.get("notes") or {}).get("it", ""), "note_en": (rec.get("notes") or {}).get("en", "")})
    d.update(base)
    d["nutper"] = "100 ml" if cat in CAT_LIQUIDE else "100 g"
    if not d["vol"]:
        d["vol"], d["wt"] = formato_da_descrizione(desc or p["name"])
    for c, _ in LANG5:
        d["ing_" + c] = ((rec.get("ingredients") or {}).get(c) or "").replace("**", "")
        d["pk_" + c] = _pk_testo((rec.get("packaging") or {}).get(c))
    for k, _ in NUT:
        d["n_" + k] = str((rec.get("nutrition") or {}).get(k, ""))
    return d


def scrivi_fogli_schede(wb, prods, master, codici, desc, finali):
    foglio, sch = leggi_foglio_schede(), schede_esistenti()
    ws = wb.create_sheet("Schede prodotti")
    ws.append([h for _, h, _, _ in SCHEDE_FIELDS])
    for c in ws[1]:
        c.font = Font(bold=True)
        c.fill = GOLD
        c.alignment = Alignment(wrap_text=True, vertical="center")
    for i, (_, _, w, _) in enumerate(SCHEDE_FIELDS, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "D2"
    for code, p in codici_scheda(prods, codici):
        ean = master.get(code, {}).get("ean", "")
        disp = finali.get(code, {}).get("disp", p.get("available", True))
        d = riga_schede(code, p, ean, foglio, sch, desc.get(code, ""), ordine_txt(master.get(code, {}).get("ordine")), disp)
        ws.append([d[k] for k, *_ in SCHEDE_FIELDS])
    for row in ws.iter_rows(min_row=2):
        for c, (k, _, _, wrap) in zip(row, SCHEDE_FIELDS):
            c.number_format = "@"
            c.alignment = Alignment(wrap_text=wrap, vertical="top")
            if k in GRIGIE:
                c.fill = GRAY
    ws.auto_filter.ref = ws.dimensions
    ws["A1"].comment = Comment("Schede tecniche di TUTTI i prodotti dello shop (stesse righe e stesso ordine del foglio Codici Mexal). "
                               "Colonne grigie = vengono dal foglio Codici Mexal, non modificarle. Annata, grado, uvaggio e colore "
                               "solo per vini/liquori/birra. 'Valori nutrizionali riferiti a': scrivi 100 ml oppure 100 g. Annata e Grado alcolico: "
                               "da compilare. Allergeni: si mettono in grassetto da soli (solfiti, uova, latte...). "
                               "Imballaggi: una riga per elemento, campi separati da |  (codice | elemento | materiale | smaltimento). "
                               "Dopo la modifica: python aggiorna_codici_mexal.py --importa", "Claude")
    wp = wb.create_sheet("Produttore")
    wp.append(["Campo", "Valore"])
    for c in wp[1]:
        c.font = Font(bold=True)
        c.fill = GOLD
    prod = leggi_foglio_produttore()
    old = sch.get("producer") or {}
    for k, h in H_PRODUTTORE:
        wp.append([h, prod.get(h) or old.get(k, "")])
    wp.column_dimensions["A"].width = 22
    wp.column_dimensions["B"].width = 60


def importa_schede(prods, master):
    foglio = leggi_foglio_schede()
    if not foglio:
        print("Foglio 'Schede prodotti' assente: schede.json non toccato (lancia prima lo script senza opzioni).")
        return
    sch = schede_esistenti()
    prod_f = leggi_foglio_produttore()
    producer = {k: (prod_f.get(h) or (sch.get("producer") or {}).get(k, "")) for k, h in H_PRODUTTORE}
    out = {"_note": sch.get("_note") or "Schede tecniche prodotto (generato da aggiorna_codici_mexal.py --importa dal foglio 'Schede vini').",
           "producer": producer, "products": {}}
    senza, avvisi = [], []
    princ = principale(prods)
    for p in prods:
        code = p.get("mexal")
        d = foglio.get(code or "")
        if not d:
            continue
        if (not any(d["ing_" + c] for c, _ in LANG5) and not d["n_kcal"]
                and not any(d["pk_" + c] for c, _ in LANG5) and not d["abv"] and not d["allerg"]):
            if princ.get(code) is p:
                senza.append(f"{p['id']} {p['name']}")
            continue
        cat = p.get("category", "")
        rec = {"kind": "wine" if cat in ("WINE", "SPARKLING") else ("oil" if cat == "EVO OIL" else
                                                                   ("spirit" if cat in ("DISTILLATES", "BEER") else "food"))}
        for key, nome in (("source", "source"), ("sku", "sku"), ("origin", "origin"), ("color", "color"),
                          ("geo", "geo"), ("grapes", "grapes"), ("vintage", "vintage"), ("maker", "maker")):
            if d[key]:
                rec[nome] = d[key].upper() if key in ("origin", "color") else d[key]
        for key, nome in (("allerg", "allergens"), ("tracce", "traces")):
            lst = [x.strip().lower() for x in d[key].replace(";", ",").split(",") if x.strip()]
            for x in lst:
                if x not in ALLERGENI_NOTI:
                    avvisi.append(f"{code}: allergene non riconosciuto {x!r} (nel popup non sara' tradotto)")
            if lst:
                rec[nome] = lst
        for key, nome in (("grown", "grown_in"), ("milled", "milled_in")):
            if d[key]:
                rec[nome] = d[key].upper()
        ean = master.get(code, {}).get("ean") or d["ean"]
        if ean:
            rec["ean"] = ean
        per = d["nutper"].lower().replace("100", "").strip()
        if per in ("ml", "g"):
            rec["nutrition_per"] = per
        elif d["nutper"]:
            avvisi.append(f"{code}: 'riferiti a' non valido {d['nutper']!r} (scrivi 100 ml o 100 g)")
        for key, nome, cast in (("vol", "volume_ml", int), ("wt", "weight_g", int)):
            if d[key]:
                try:
                    rec[nome] = cast(float(d[key].replace(",", ".")))
                except ValueError:
                    avvisi.append(f"{code}: formato non valido {d[key]!r}")
        abv = _decimale(d["abv"])
        if abv is None:
            avvisi.append(f"{code}: grado alcolico non valido {d['abv']!r} (ignorato)")
        elif abv:
            if not (0 < float(abv) < 90):
                avvisi.append(f"{code}: grado alcolico fuori range {abv}")
            rec["abv"] = abv
        rec["ingredients"] = {c: _grassetto(d["ing_" + c], c) for c, _ in LANG5 if d["ing_" + c]}
        nut = {}
        for k, _ in NUT:
            v = _decimale(d["n_" + k])
            if v is None:
                avvisi.append(f"{code}: valore nutrizionale non valido per {k}: {d['n_' + k]!r}")
            elif v != "":
                nut[k] = v
        if nut:
            rec["nutrition"] = nut
        pk = {c: _pk_lista(d["pk_" + c]) for c, _ in LANG5 if d["pk_" + c]}
        if pk:
            rec["packaging"] = pk
        notes = {c: d["note_" + c] for c in ("it", "en") if d["note_" + c]}
        if notes:
            rec["notes"] = notes
        out["products"][str(p["id"])] = rec
    with open(SCHEDE_JSON, "w", encoding="utf-8", newline="\n") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"Schede tecniche: {len(out['products'])} prodotti scritti in schede.json")
    if senza:
        print("Righe senza ingredienti/valori (nessuna scheda nello shop):")
        for x in senza:
            print(" -", x)
    for x in avvisi:
        print("ATTENZIONE:", x)
    manca = [p["name"] for p in prods if str(p["id"]) in out["products"] and "abv" not in out["products"][str(p["id"])]
             and not str(p["id"]).endswith("_gift") and p.get("category") in CAT_ALCOL]
    if manca:
        print(f"Grado alcolico mancante in {len(manca)} schede: " + "; ".join(manca))


importa_iva = importa   # vecchio nome del comando


def main():
    if "--importa" in sys.argv or "--importa-iva" in sys.argv:
        importa()
        return
    if not os.path.exists(EXPORT):
        sys.exit("Manca il file: " + EXPORT)
    export = leggi_export()
    by_code = {r[0]: r for r in export}
    prods = json.load(open(PRODUCTS, encoding="utf-8"))

    problemi = []
    for p in prods:
        c = p.get("mexal")
        if not c:
            problemi.append(f"id {p['id']} ({p['name']}): nessun codice Mexal")
        elif c not in by_code:
            problemi.append(f"id {p['id']} ({p['name']}): il codice {c} non esiste nell'esportazione Mexal")
    usati = {p.get("mexal") for p in prods}
    princ = principale(prods)

    master = leggi_master()
    vecchi = leggi_vecchi_fogli(prods) if not any(m["ha_colonne_shop"] for m in master.values()) else {}

    # descrizioni: quella scritta nell'Excel ha la precedenza sull'esportazione
    desc, desc_diverse = {}, []
    for r in export:
        mine = master.get(r[0], {}).get("desc") or ""
        desc[r[0]] = mine or r[1]
        if mine and mine != r[1]:
            desc_diverse.append(r[0])

    wb = openpyxl.Workbook()

    def intestazione(ws, head, widths):
        ws.append(head)
        for c in ws[1]:
            c.font = Font(bold=True)
            c.fill = GOLD
            c.alignment = Alignment(wrap_text=True, vertical="center")
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"

    # --- foglio 1: Codici Mexal (UNICO foglio da modificare) ---
    ws = wb.active
    ws.title = "Codici Mexal"
    intestazione(ws, H_MASTER, [12, 70, 6, 8, 22, 9, 12, 10, 12, 12, 8, 52, 52, 52, 52, 52])
    finali = {}
    for r in export:
        code = r[0]
        row = [code, desc[code], r[2], ordine_txt(master.get(code, {}).get("ordine")), r[3], r[4], r[5],
               "si" if code in usati else ""]
        if code in princ:
            v = valori_shop(code, princ[code], master, vecchi)
            finali[code] = v
            row += ["si" if v["disp"] else "no", v["prezzo"], num_fmt(v["iva"]), v["name"]] + [v["names"][c] for c, _ in LINGUE]
        else:
            row += [""] * 8
        ws.append(row)
    for row in ws.iter_rows(min_row=2):
        for c in list(row[:9]) + list(row[11:]):
            c.number_format = "@"
        row[9].number_format = "0.00"
        row[10].number_format = "General"
        if row[7].value == "si":
            row[3].fill = YELLOW
            for c in row[8:]:
                c.fill = YELLOW
    ws.auto_filter.ref = ws.dimensions
    ws["I1"].comment = Comment("Colonne da I a P: si compilano solo per i codici 'Nello shop = si'. Dopo la modifica "
                               "si lancia: python aggiorna_codici_mexal.py --importa", "Claude")
    ws["D1"].comment = Comment("Ordine di visualizzazione nello shop (= campo 'sort' di products.json). Non usare i numeri "
                               "riservati agli omaggi (il 5_gift sta a 8). Si compila per i codici 'Nello shop = si'.", "Claude")

    # --- foglio 2: Abbinamento shop (vista, riscritta dallo script) ---
    ws2 = wb.create_sheet("Abbinamento shop")
    intestazione(ws2, ["ID shop", "Categoria", "Codice Mexal", "Nome inglese (shop)", "Disponibile", "Prezzo EUR", "IVA %",
                       "Descrizione Mexal"], [9, 13, 13, 58, 12, 12, 8, 70])
    # --- foglio 3: Nomi per lingua (vista) ---
    ws3 = wb.create_sheet("Nomi per lingua")
    intestazione(ws3, ["ID shop", "Codice Mexal", "Nome inglese (shop)"] + [h for _, h in LINGUE], [9, 13, 58, 58, 58, 58, 58])
    diverse = []
    for p in prods:
        pid = str(p["id"])
        code = p.get("mexal", "")
        gift = pid.endswith("_gift")
        v = finali.get(code) or {"disp": p.get("available", True), "prezzo": float(p["price"]), "iva": p.get("vat"),
                                 "name": p["name"], "names": p.get("names") or {}}
        prezzo = 0 if gift else v["prezzo"]
        ws2.append([pid, p["category"], code, v["name"], "si" if v["disp"] else "no", prezzo, num_fmt(v["iva"]),
                    desc.get(code, "NON TROVATO")])
        ws3.append([pid, code, v["name"]] + [(v["names"].get(c) or v["name"]) for c, _ in LINGUE])
        if (v["disp"] != p.get("available", True) or abs(prezzo - float(p["price"])) > 1e-9 or v["name"] != p["name"]
                or (v["iva"] is not None and num_fmt(v["iva"]) != p.get("vat"))
                or any((v["names"].get(c) or v["name"]) != (p.get("names") or {}).get(c, p["name"]) for c, _ in LINGUE)):
            diverse.append(pid)
    for w in (ws2, ws3):
        for row in w.iter_rows(min_row=2):
            for c in row:
                c.fill = GRAY
        w["A1"].comment = Comment("Foglio generato dallo script a partire da 'Codici Mexal': non modificarlo "
                                  "(le modifiche si perdono). Modifica 'Codici Mexal'.", "Claude")
    for row in ws2.iter_rows(min_row=2):
        row[5].number_format = "0.00"
    scrivi_fogli_schede(wb, prods, master, [r[0] for r in export], desc, finali)
    wb.save(OUT)

    scrivi_codes_json({code: desc[code] for code in desc})
    print("Scritto:", CODES_JSON)
    print(f"Codici Mexal letti: {len(export)} | prodotti shop: {len(prods)} | non nello shop: {len(export) - len(usati & set(by_code))}")
    print("Scritto:", OUT)
    if vecchi:
        print("Prima esecuzione col nuovo formato: i valori dei vecchi fogli sono stati riportati in 'Codici Mexal'.")
    if desc_diverse:
        print(f"NOTA: {len(desc_diverse)} descrizioni nell'Excel sono diverse dall'esportazione Mexal "
              f"(Mexal e' ancora indietro?): {', '.join(desc_diverse)}")
    if problemi:
        print("\nATTENZIONE:")
        for x in problemi:
            print(" -", x)
        sys.exit(1)
    print("Tutti i prodotti dello shop hanno un codice Mexal valido.")
    if diverse:
        print(f"\nNOTA: nell'Excel {len(diverse)} prodotti sono diversi da products.json (id: {', '.join(diverse)}).")
        print("Per applicarli: python aggiorna_codici_mexal.py --importa")


if __name__ == "__main__":
    main()
