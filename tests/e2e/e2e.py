"""
Test de bout en bout dans Chromium (Playwright), sur le VRAI index.html servi par
scripts/dev-server.mjs (mêmes en-têtes de sécurité que Vercel, dont la CSP).

Simulé au niveau réseau (le code de l'application n'est pas modifié) :
  • Supabase (REST, Auth, Storage) : petite base en mémoire ci-dessous ;
  • /api/tmdb, /api/admins, /api/setup : réponses simulées (leur logique serveur
    est testée séparément par tests/api) ;
  • CDN jsdelivr : fichiers servis depuis node_modules (mêmes versions figées) ;
  • images TMDB : affiches générées.

Lancement :
  SUPABASE_URL=https://test-projet.supabase.co SUPABASE_ANON_KEY=anon PORT=3100 node scripts/dev-server.mjs &
  python3 tests/e2e/e2e.py
"""
import base64, copy, datetime, io, json, re, sys, time, uuid
from zoneinfo import ZoneInfo
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright, Route, expect

BASE = "http://localhost:3100"
SUPA = "https://test-projet.supabase.co"
ROOT = Path(__file__).resolve().parents[2]
NM = ROOT / "node_modules"
OUT = Path(__file__).parent / "screenshots"
OUT.mkdir(exist_ok=True)

# ───────────────────────── Base simulée ─────────────────────────
OWNER = "11111111-1111-1111-1111-111111111111"
LIDO = "22222222-2222-2222-2222-222222222222"
USERS = {
    OWNER: {"email": "matthias.perso@exemple.fr", "password": "MonMotDePasse1"},
    LIDO: {"email": "contact@lido.example", "password": None},
}
DB = {
    "admin_profiles": [],
    "formats": [
        {"id": 1, "code": "small", "label": "Petit format", "default_price_cents": 800, "sort_order": 1, "is_active": True},
        {"id": 2, "code": "large", "label": "Grand format", "default_price_cents": 1500, "sort_order": 2, "is_active": True},
    ],
    "locations": [
        {"id": "loc-a", "name": "Réserve A", "notes": None, "sort_order": 0, "is_active": True, "created_at": "2026-01-01"},
        {"id": "loc-c2", "name": "Carton 2", "notes": None, "sort_order": 1, "is_active": True, "created_at": "2026-01-01"},
    ],
    "app_settings": {"id": True, "catalog_name": "Ciné Affiches", "cinema_name": "Le Lido",
                     "tagline": "Découvrez les affiches de films disponibles au cinéma.",
                     "contact_note": "Les affiches sont en vente à la caisse du cinéma.", "logo_path": None, "accent_color": None,
                     "show_prices": True, "show_recent": True, "recent_count": 8, "pdf_include_thumbnails": True, "pdf_include_prices": False,
                     "pickup_days": 10, "reminder_days": 3, "require_mfa": True, "reservation_notify_hour": 9, "logo_scale": 100, "reservation_notify_minute": 0, "reservation_notified_on": None},
    "films": [], "visuals": [], "movements": [], "files": {}, "reservations": [], "sales": [], "views": {},
}
# Double authentification simulée : facteurs TOTP par compte ; le bon code est toujours MFA_CODE.
FACTORS = {}
REVOKED = set()
MFA_CODE = "246810"


def today(): return datetime.datetime.now(ZoneInfo("Europe/Paris")).date().isoformat()
def day_shift(n): return (datetime.datetime.now(ZoneInfo("Europe/Paris")).date() + datetime.timedelta(days=n)).isoformat()
def now_iso(): return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
COLORS = {}
SRC = [("Interstellar", "Interstellar", 2014, (24, 38, 64), 157336), ("Dune : Deuxième partie", "Dune: Part Two", 2024, (176, 82, 26), 693134),
       ("Super Mario Bros. le film", "The Super Mario Bros. Movie", 2023, (200, 40, 40), 502356), ("Le Fabuleux Destin d'Amélie Poulain", None, 2001, (40, 110, 60), 194),
       ("La La Land", None, 2016, (70, 40, 120), 313369), ("Le Voyage de Chihiro", "千と千尋の神隠し", 2001, (30, 120, 140), 129)]
for i, (t, o, y, col, tid) in enumerate(SRC):
    fid = f"film-{i}"
    DB["films"].append({"id": fid, "tmdb_id": tid, "title": t, "original_title": o or t, "release_date": f"{y}-06-01", "release_year": y, "overview": "Un film remarquable projeté au Lido.",
                        "genres": [["Science-Fiction", "Drame"], ["Science-Fiction"], ["Animation", "Comédie"], ["Comédie"], ["Musical"], ["Animation"]][i], "runtime": 120, "director": "Réalisateur", "tmdb_poster_path": f"/p{i}a.jpg"})
    for j, (suf, label) in enumerate([("a", "Affiche française"), ("b", "Affiche teaser")][: 2 if i in (0, 2) else 1]):
        path = f"/p{i}{suf}.jpg"
        COLORS[path] = (col if j == 0 else tuple(min(255, c + 70) for c in col), t, label)
        vid = f"vis-{i}{suf}"
        stocks = [] if i == 4 else [{"id": f"s-{vid}-1", "visual_id": vid, "format_id": 1, "location_id": "loc-a", "quantity": 3}]
        if j == 0 and i in (0, 2):
            stocks.append({"id": f"s-{vid}-2", "visual_id": vid, "format_id": 2, "location_id": "loc-c2", "quantity": 4})
        DB["visuals"].append({"id": vid, "film_id": fid, "reference_code": f"AF-{len(DB['visuals']) + 1:04d}", "label": label, "source": "tmdb", "tmdb_file_path": path,
                              "tmdb_language": "fr" if j == 0 else None, "image_path": None, "thumb_path": None, "status": "published",
                              "created_at": f"2026-0{1 + len(DB['visuals'])}-01T10:00:00Z", "stocks": stocks, "prices": []})
CALLS = []


def film(fid): return next(f for f in DB["films"] if f["id"] == fid)
def vis(vid): return next(v for v in DB["visuals"] if v["id"] == vid)
def prof(uid): return next((p for p in DB["admin_profiles"] if p["user_id"] == uid), None)


def jwt(uid, aal="aal1", sid=None):
    enc = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'HS256', 'typ': 'JWT'})}.{enc({'sub': uid, 'role': 'authenticated', 'aud': 'authenticated', 'exp': int(time.time()) + 3600, 'email': USERS[uid]['email'], 'aal': aal, 'sid': sid or f'sid-{uid}', 'amr': [{'method': 'password', 'timestamp': int(time.time())}]})}.c2ln"


def claims(headers):
    a = headers.get("authorization", "")
    try:
        return json.loads(base64.urlsafe_b64decode(a.split(".")[1] + "=="))
    except Exception:
        return {}


def uid_from(headers): return claims(headers).get("sub")


def mfa_ok(headers):
    """Même règle que la base : code validé (aal2) obligatoire si le réglage l'exige."""
    return not DB["app_settings"].get("require_mfa", True) or claims(headers).get("aal") == "aal2"


def user_obj(uid):
    return {"id": uid, "aud": "authenticated", "role": "authenticated", "email": USERS[uid]["email"], "email_confirmed_at": "2026-01-01T00:00:00Z",
            "app_metadata": {"provider": "email"}, "user_metadata": {}, "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
            "factors": [{k: f[k] for k in ("id", "friendly_name", "factor_type", "status", "created_at", "updated_at")} for f in FACTORS.get(uid, [])]}


def session(uid, aal="aal1"):
    return {"access_token": jwt(uid, aal), "token_type": "bearer", "expires_in": 3600, "expires_at": int(time.time()) + 3600, "refresh_token": f"r-{uid}", "user": user_obj(uid)}


def active_admin(uid):
    p = prof(uid)
    return p and p["status"] == "active"


def reserved(stock_id):
    return sum(r["quantity"] for r in DB["reservations"] if r["status"] == "active" and r["stock_id"] == stock_id)


def upcoming(v): return bool(v.get("available_from") and v["available_from"] > today())


def catalog():
    out = []
    for v in DB["visuals"]:
        if v["status"] != "published":
            continue
        fm = []
        for f in DB["formats"]:
            if not f["is_active"]:
                continue
            q = sum(s["quantity"] for s in v["stocks"] if s["format_id"] == f["id"])
            free = q - sum(reserved(s["id"]) for s in v["stocks"] if s["format_id"] == f["id"])
            if q > 0:   # comme le vrai serveur : jamais de prix pour la vitrine
                fm.append({"format_id": f["id"], "code": f["code"], "label": f["label"], "free": free > 0})
        if fm and (any(x["free"] for x in fm) or upcoming(v)):
            fi = film(v["film_id"])
            out.append({"visual_id": v["id"], "film_id": fi["id"], "title": fi["title"], "original_title": fi["original_title"], "release_date": fi["release_date"],
                        "release_year": fi["release_year"], "overview": fi["overview"], "genres": fi["genres"], "runtime": fi["runtime"], "director": fi["director"],
                        "label": v["label"], "reference_code": v["reference_code"], "source": v["source"], "tmdb_file_path": v["tmdb_file_path"],
                        "image_path": v["image_path"], "thumb_path": v["thumb_path"], "added_at": v["created_at"], "formats": fm,
                        "available_from": v.get("available_from"), "upcoming": upcoming(v), "release_date_fr": fi.get("release_date_fr")})
    return out


def apply_delta(uid, vid, fid, lid, delta, reason, note):
    v = vis(vid)
    s = next((x for x in v["stocks"] if x["format_id"] == fid and x["location_id"] == lid), None)
    if not s:
        s = {"id": str(uuid.uuid4()), "visual_id": vid, "format_id": fid, "location_id": lid, "quantity": 0}
        v["stocks"].append(s)
    if s["quantity"] + delta < 0:
        raise ValueError(f"Stock insuffisant : {s['quantity']} exemplaire(s) à cet emplacement.")
    if delta < 0 and s["quantity"] + delta < reserved(s["id"]):
        raise ValueError(f"Impossible : {reserved(s['id'])} exemplaire(s) réservé(s) pour des clients à cet emplacement.")
    if delta < 0 and reason not in ("sale", "transfer") and not (note or "").strip():
        raise ValueError("Indiquez le motif de cette sortie de stock.")
    if reason == "sale" and upcoming(v):
        raise ValueError(f"Cette affiche n'est en vente qu'à partir du {v['available_from']}.")
    before = s["quantity"]
    s["quantity"] += delta
    p = prof(uid)
    DB["movements"].insert(0, {"id": len(DB["movements"]) + 1, "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "stock_id": s["id"], "visual_id": vid,
                               "film_id": v["film_id"], "format_id": fid, "location_id": lid, "film_title": film(v["film_id"])["title"], "visual_ref": v["reference_code"],
                               "visual_label": v["label"], "format_label": next(f["label"] for f in DB["formats"] if f["id"] == fid),
                               "location_name": next(l["name"] for l in DB["locations"] if l["id"] == lid), "quantity_before": before, "delta": delta,
                               "quantity_after": s["quantity"], "reason": reason, "note": note, "actor_id": uid, "actor_name": (p or {}).get("display_name") or USERS[uid]["email"],
                               "reviewed_at": now_iso() if delta < 0 and reason not in ("sale", "transfer") and (p or {}).get("role") in ("owner", "manager") else None,
                               "reviewed_by_name": (p or {}).get("display_name") if delta < 0 and reason not in ("sale", "transfer") and (p or {}).get("role") in ("owner", "manager") else None})
    return s["quantity"]


def parse_eur(t):
    try: return round(float(t.replace(",", ".").replace("€", "").strip()) * 100)
    except ValueError: return None


def list_price(vid, fid):
    v = vis(vid)
    custom = next((x["price_cents"] for x in v["prices"] if x["format_id"] == fid), None)
    return custom if custom is not None else next(f["default_price_cents"] for f in DB["formats"] if f["id"] == fid)


def record_sale(uid, vid, fid, lid, qty, price, buyer, payment, price_note, note):
    """Comme public._record_sale : contrôles, mouvement « Vente » et montant (lisible par le principal seulement)."""
    if price is None or price < 0: raise ValueError("Indiquez le prix de vente.")
    if payment not in ("cash", "card"): raise ValueError("Indiquez le moyen de paiement (espèces ou carte).")
    lp = list_price(vid, fid)
    why = (price_note or "").strip() or None
    if lp is not None and price != lp and not why: raise ValueError("Le prix a été changé : indiquez pourquoi.")
    q = apply_delta(uid, vid, fid, lid, -qty, "sale", note)
    DB["sales"].insert(0, {"movement_id": DB["movements"][0]["id"], "created_at": DB["movements"][0]["created_at"], "quantity": qty, "unit_price_cents": price,
                           "list_price_cents": lp, "total_cents": qty * price, "buyer": buyer, "payment": payment, "price_note": why if lp is None or price != lp else None})
    return q


def respond(route, data, status=200, headers=None):
    h = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "*", "content-type": "application/json"}
    h.update(headers or {})
    route.fulfill(status=status, headers=h, body=json.dumps(data) if data is not None else "")


def err(route, code, message, status=400):
    respond(route, {"code": code, "message": message, "details": None, "hint": None}, status)


# ── Temps réel simulé (protocole Supabase Realtime 2.0.0 : tableaux JSON) ──
SOCKETS = []          # (ws, sujets rejoints)
LIVE_SIGNALS = []
SALE_CALLS = []       # appels sell_stock
NOTIFY_CALLS = []     # appels /api/notify
INVITES = []          # invitations envoyées (avec le rôle)
SYNC_CALLS = []       # appels /api/films-sync
PUSH = {}             # appareils enregistrés pour les notifications (endpoint → ligne)
TEST_VAPID_PUB = base64.urlsafe_b64encode(b"\x04" + bytes(range(64))).decode().rstrip("=")     # signaux « catalogue » envoyés à la vitrine
READONLY_RPC = {"get_public_catalog", "get_public_settings", "is_initialized", "my_admin_profile", "is_admin", "is_owner"}


def handle_ws(ws):
    joined = set()
    SOCKETS.append((ws, joined))

    def on_msg(message):
        join_ref, ref, topic, event, payload = json.loads(message)
        if event == "phx_join":
            joined.add(topic)
            pc = [dict(b, id=i + 1) for i, b in enumerate(((payload or {}).get("config") or {}).get("postgres_changes") or [])]
            ws.send(json.dumps([join_ref, ref, topic, "phx_reply", {"status": "ok", "response": {"postgres_changes": pc}}]))
        elif event in ("heartbeat", "phx_leave", "access_token"):
            ws.send(json.dumps([join_ref, ref, topic, "phx_reply", {"status": "ok", "response": {}}]))
    ws.on_message(on_msg)


def notify_vitrine():
    """Comme le déclencheur SQL : un simple signal, sans donnée, sur le canal « vitrine »."""
    LIVE_SIGNALS.append(time.time())
    for ws, joined in list(SOCKETS):
        if "realtime:vitrine" in joined:
            try:
                ws.send(json.dumps([None, None, "realtime:vitrine", "broadcast", {"type": "broadcast", "event": "catalogue", "payload": {"at": time.time()}}]))
            except Exception as e:
                print("WS-ERR", repr(e)[:200])


def handle_supabase(route: Route):
    handle_supabase_inner(route)
    req = route.request
    path = urlparse(req.url).path
    if req.method in ("POST", "PATCH", "DELETE") and path.startswith("/rest/v1/") and path.rsplit("/", 1)[1] not in READONLY_RPC:
        notify_vitrine()


def handle_supabase_inner(route: Route):
    req = route.request
    if req.method == "OPTIONS":
        return respond(route, None, 200)
    u = urlparse(req.url)
    path, q = u.path, parse_qs(u.query)
    uid = uid_from(req.headers)
    raw_body = req.post_data_buffer
    try:
        body = json.loads(req.post_data) if req.post_data and "json" in (req.headers.get("content-type") or "") else {}
    except Exception:
        body = {}
    CALLS.append((req.method, path, body, uid))
    single = "vnd.pgrst.object" in (req.headers.get("accept") or "")

    # ── Auth ──
    if path == "/auth/v1/token":
        email, pw = body.get("email", "").lower(), body.get("password")
        for k, u2 in USERS.items():
            if u2["email"] == email and u2["password"] and u2["password"] == pw:
                return respond(route, session(k))
        return respond(route, {"code": 400, "error_code": "invalid_credentials", "msg": "Invalid login credentials"}, 400)
    if path == "/auth/v1/user" and req.method == "GET":
        if claims(req.headers).get("sid") in REVOKED:  # session coupée par le serveur
            return respond(route, {"code": 403, "error_code": "session_not_found", "msg": "Session from session_id claim in JWT does not exist"}, 403)
        return respond(route, user_obj(uid)) if uid in USERS else respond(route, {"msg": "invalid"}, 401)
    if path == "/auth/v1/user" and req.method == "PUT":
        if body.get("password"):
            USERS[uid]["password"] = body["password"]
        return respond(route, user_obj(uid))
    if path == "/auth/v1/logout":
        return respond(route, None, 204)
    if path == "/auth/v1/factors" and req.method == "POST":
        fid = str(uuid.uuid4())
        FACTORS.setdefault(uid, []).append({"id": fid, "friendly_name": body.get("friendly_name"), "factor_type": "totp", "status": "unverified", "created_at": now_iso(), "updated_at": now_iso()})
        uri = f"otpauth://totp/{body.get('issuer') or 'Supabase'}:{USERS[uid]['email']}?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer={body.get('issuer') or 'Supabase'}"
        return respond(route, {"id": fid, "type": "totp", "friendly_name": body.get("friendly_name"), "totp": {"qr_code": "<svg xmlns='http://www.w3.org/2000/svg'/>", "secret": "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", "uri": uri}})
    m = re.match(r"^/auth/v1/factors/([^/]+)/challenge$", path)
    if m:
        return respond(route, {"id": f"ch-{m.group(1)}", "type": "totp", "expires_at": int(time.time()) + 300})
    m = re.match(r"^/auth/v1/factors/([^/]+)/verify$", path)
    if m:
        f = next((x for x in FACTORS.get(uid, []) if x["id"] == m.group(1)), None)
        if not f or body.get("code") != MFA_CODE:
            return respond(route, {"code": 422, "error_code": "mfa_verification_failed", "msg": "Invalid TOTP code entered"}, 422)
        f["status"] = "verified"
        return respond(route, session(uid, "aal2"))
    m = re.match(r"^/auth/v1/factors/([^/]+)$", path)
    if m and req.method == "DELETE":
        FACTORS[uid] = [x for x in FACTORS.get(uid, []) if x["id"] != m.group(1)]
        return respond(route, {"id": m.group(1)})
    if path == "/auth/v1/recover":
        return respond(route, {})

    # ── Storage ──
    m = re.match(r"^/storage/v1/object/public/posters/(.+)$", path)
    if m:
        data = DB["files"].get(unquote(m.group(1)))
        return route.fulfill(status=200 if data else 404, body=data or b"", headers={"content-type": "image/jpeg", "access-control-allow-origin": "*"})
    m = re.match(r"^/storage/v1/object/posters/(.+)$", path)
    if m and req.method == "POST":
        if not active_admin(uid) or not mfa_ok(req.headers):
            return respond(route, {"statusCode": "403", "error": "Unauthorized", "message": "new row violates row-level security policy"}, 403)
        data = raw_body
        ct = req.headers.get("content-type") or ""
        if "multipart/form-data" in ct:  # Supabase envoie les fichiers en formulaire multipart
            boundary = ct.split("boundary=")[1].encode()
            for part in data.split(b"--" + boundary):
                head, _, content = part.partition(b"\r\n\r\n")
                if b"filename" in head or b"image/" in head:
                    data = content.rstrip(b"\r\n-")
                    break
        DB["files"][unquote(m.group(1))] = data
        return respond(route, {"Key": f"posters/{m.group(1)}", "Id": str(uuid.uuid4())})
    if path == "/storage/v1/object/posters" and req.method == "DELETE":
        return respond(route, [])

    # ── RPC ──
    if path.startswith("/rest/v1/rpc/"):
        fn = path.rsplit("/", 1)[1]
        if fn == "get_public_catalog": return respond(route, catalog())
        if fn == "record_view":   # vitrine : compteur anonyme, fiches publiées seulement
            v = next((x for x in DB["visuals"] if x["id"] == body.get("p_visual_id") and x["status"] == "published"), None)
            if v:
                k = (v["id"], time.strftime("%Y-%m-%d")); DB["views"][k] = min(DB["views"].get(k, 0) + 1, 5000)
            return respond(route, None)
        if fn == "get_public_settings": return respond(route, [{k: DB["app_settings"][k] for k in ("catalog_name", "cinema_name", "tagline", "contact_note", "logo_path", "accent_color", "show_prices", "show_recent", "recent_count", "logo_scale")}])
        if fn == "is_initialized": return respond(route, len(DB["admin_profiles"]) > 0)
        if fn == "my_admin_profile":
            p = prof(uid)
            return respond(route, [dict({k: p[k] for k in ("user_id", "email", "display_name", "role", "status")}, mfa_required=DB["app_settings"]["require_mfa"])] if p else [])
        if fn == "activate_my_account":
            p = prof(uid)
            if not p: return err(route, "42501", "Aucune invitation pour ce compte.")
            if p["status"] == "invited":
                p.update(status="active", activated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ"))
                if (body.get("p_display_name") or "").strip(): p["display_name"] = body["p_display_name"].strip()
            return respond(route, p["status"])
        if fn == "update_my_display_name":   # comme la base : administrateur actif AVEC double authentification validée
            if not active_admin(uid) or not mfa_ok(req.headers): return err(route, "42501", "Accès réservé aux administrateurs actifs.", 401)
            prof(uid)["display_name"] = body.get("p_name") or None
            return respond(route, None)
        if not active_admin(uid) or not mfa_ok(req.headers):
            return err(route, "42501", "Accès réservé aux administrateurs actifs.", 401)
        owner = prof(uid)["role"] == "owner"
        manager = prof(uid)["role"] in ("owner", "manager")   # Administrateur ou Principal
        if fn == "set_binder":
            for vid in body["p_ids"]:
                vis(vid)["binder_added_at"] = now_iso() if body["p_in"] else None
            return respond(route, len(body["p_ids"]))
        if fn == "create_reservation":
            v = vis(body["p_visual_id"])
            st = next((x for x in v["stocks"] if x["format_id"] == body["p_format_id"] and x["location_id"] == body["p_location_id"]), None)
            phone = re.sub(r"[^0-9+]", "", body.get("p_phone") or "")
            if not (body.get("p_name") or "").strip(): return err(route, "22023", "Indiquez le nom du client.")
            if not re.fullmatch(r"\+?[0-9]{6,15}", phone): return err(route, "22023", "Numéro de téléphone invalide.")
            free = st["quantity"] - reserved(st["id"]) if st else 0
            if free < body["p_quantity"]: return err(route, "23514", f"Plus que {max(free, 0)} exemplaire(s) libre(s) à cet emplacement.")
            num = len(DB["reservations"]) + 1
            r = {"id": str(uuid.uuid4()), "number": num, "stock_id": st["id"], "visual_id": v["id"], "format_id": body["p_format_id"], "location_id": body["p_location_id"],
                 "quantity": body["p_quantity"], "customer_name": body["p_name"].strip(), "customer_phone": phone, "note": body.get("p_note"), "status": "active",
                 "due_date": None, "notified_at": None, "reminded_at": None, "created_at": now_iso(), "created_by_name": prof(uid).get("display_name") or USERS[uid]["email"],
                 "closed_at": None, "closed_by_name": None, "purged_at": None}
            DB["reservations"].insert(0, r)
            return respond(route, {"id": r["id"], "number": num})
        if fn in ("update_reservation", "complete_reservation", "cancel_reservation"):
            r = next(x for x in DB["reservations"] if x["id"] == body["p_id"])
            if r["status"] != "active": return err(route, "22023", "Cette réservation est terminée.")
            if fn == "update_reservation":
                p = body["p"]
                for k in ("customer_name", "note", "due_date", "quantity"):
                    if k in p: r[k] = p[k]
                if "customer_phone" in p: r["customer_phone"] = re.sub(r"[^0-9+]", "", p["customer_phone"])
                if "notified" in p: r["notified_at"] = now_iso() if p["notified"] else None
                if "reminded" in p: r["reminded_at"] = now_iso() if p["reminded"] else None
            elif fn == "complete_reservation":
                if upcoming(vis(r["visual_id"])): return err(route, "23514", "Cette affiche n'est en vente qu'à partir du …")
                r["status"] = "sold"   # libère les exemplaires avant la vente (comme la base, dans la même transaction)
                try: record_sale(uid, r["visual_id"], r["format_id"], r["location_id"], r["quantity"], body.get("p_unit_price_cents"), body.get("p_buyer") or "customer",
                                 body.get("p_payment"), body.get("p_price_note"), f"Réservation n° {r['number']}")
                except ValueError as e: r["status"] = "active"; return err(route, "22023", str(e))
                r["closed_at"] = now_iso()
            else:
                r.update(status="cancelled", closed_at=now_iso())
            return respond(route, None)
        if fn == "purge_reservations":
            n = 0
            for r in DB["reservations"]:
                if r["status"] != "active" and not r["purged_at"] and (r["id"] == body.get("p_id") or (not body.get("p_id") and r["closed_at"] < day_shift(-30))):
                    r.update(customer_name=None, customer_phone=None, note=None, purged_at=now_iso()); n += 1
            return respond(route, n)
        if fn == "set_reservation_settings":
            DB["app_settings"].update(pickup_days=body["p_pickup_days"], reminder_days=body["p_reminder_days"])
            return respond(route, None)
        if fn == "sell_stock":
            SALE_CALLS.append(body)
            try: return respond(route, record_sale(uid, body["p_visual_id"], body["p_format_id"], body["p_location_id"], body["p_quantity"], body["p_unit_price_cents"],
                                                   body["p_buyer"], body["p_payment"], body.get("p_price_note"), body.get("p_note")))
            except ValueError as e: return err(route, "22023", str(e))
        if fn == "save_push_subscription":
            if not active_admin(uid): return err(route, "42501", "Accès réservé aux administrateurs actifs.")
            PUSH[body["p_endpoint"]] = {"endpoint": body["p_endpoint"], "user_id": uid, "device": body.get("p_device"), "notify_sales": body.get("p_sales", True),
                                        "notify_reservations": body.get("p_reservations", True), "p256dh": body["p_p256dh"], "auth": body["p_auth"]}
            return respond(route, None)
        if fn == "delete_push_subscription":
            if PUSH.get(body["p_endpoint"], {}).get("user_id") == uid: PUSH.pop(body["p_endpoint"])
            return respond(route, None)
        if fn == "review_movements":
            if not manager: return err(route, "42501", "Action réservée aux administrateurs.")
            n = 0
            for m in DB["movements"]:
                if m["id"] in body["p_ids"] and m["delta"] < 0 and m["reason"] not in ("sale", "transfer") and not m.get("reviewed_at"):
                    m.update(reviewed_at=now_iso(), reviewed_by_name=prof(uid).get("display_name")); n += 1
            return respond(route, n)
        if fn == "adjust_stock":
            if body["p_reason"] == "sale": return err(route, "22023", "Une vente s'enregistre avec son prix et son moyen de paiement (bouton Vente).")
            try: return respond(route, apply_delta(uid, body["p_visual_id"], body["p_format_id"], body["p_location_id"], body["p_delta"], body["p_reason"], body.get("p_note")))
            except ValueError as e: return err(route, "23514", str(e))
        if fn == "set_stock_quantity":
            v = vis(body["p_visual_id"])
            s = next((x for x in v["stocks"] if x["format_id"] == body["p_format_id"] and x["location_id"] == body["p_location_id"]), {"quantity": 0})
            d = body["p_quantity"] - s["quantity"]
            try: return respond(route, apply_delta(uid, v["id"], body["p_format_id"], body["p_location_id"], d, "inventory_correction", body.get("p_note")) if d else s["quantity"])
            except ValueError as e: return err(route, "22023", str(e))
        if fn == "transfer_stock":
            try:
                apply_delta(uid, body["p_visual_id"], body["p_format_id"], body["p_from_location_id"], -body["p_quantity"], "transfer", "vers ...")
                apply_delta(uid, body["p_visual_id"], body["p_format_id"], body["p_to_location_id"], body["p_quantity"], "transfer", "depuis ...")
            except ValueError as e: return err(route, "23514", str(e))
            return respond(route, None)
        if fn == "create_poster":
            p = body["p"]
            f = p["film"]
            fid = f.get("id") or next((x["id"] for x in DB["films"] if f.get("tmdb_id") and x["tmdb_id"] == f.get("tmdb_id")), None)
            if not fid:
                fid = f"film-{len(DB['films'])}"
                DB["films"].append({"id": fid, "tmdb_id": f.get("tmdb_id"), "title": f["title"], "original_title": f.get("original_title"), "release_date": f.get("release_date"),
                                    "release_year": f.get("release_year"), "overview": f.get("overview"), "genres": f.get("genres") or [], "runtime": f.get("runtime"),
                                    "director": f.get("director"), "tmdb_poster_path": f.get("tmdb_poster_path")})
            tp = p["visual"].get("tmdb_file_path")
            dup = next((v for v in DB["visuals"] if v["film_id"] == fid and tp and v["tmdb_file_path"] == tp), None)
            if dup: return respond(route, {"status": "duplicate", "visual_id": dup["id"], "film_id": fid})
            vid = str(uuid.uuid4())
            DB["visuals"].append({"id": vid, "film_id": fid, "reference_code": f"AF-{len(DB['visuals']) + 1:04d}", "label": p["visual"].get("label"), "source": p["visual"]["source"],
                                  "tmdb_file_path": tp, "tmdb_language": p["visual"].get("tmdb_language"), "image_path": p["visual"].get("image_path"), "thumb_path": p["visual"].get("thumb_path"),
                                  "status": p["visual"]["status"], "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "stocks": [], "prices": p.get("prices", [])})
            for line in p["stock"]:
                if line["quantity"] > 0: apply_delta(uid, vid, line["format_id"], line["location_id"], line["quantity"], "stock_in", "Création de l'affiche")
            return respond(route, {"status": "created", "visual_id": vid, "film_id": fid})
        if fn in ("transfer_ownership", "admin_set_role"):
            if not owner: return err(route, "42501", "Action réservée à l'administrateur principal.")
            t = prof(body["p_user_id"])
            if fn == "transfer_ownership" or body.get("p_role") == "owner":
                if t["status"] != "active": return err(route, "22023", "Ce compte doit d'abord accepter son invitation et se connecter.")
            if fn == "transfer_ownership":
                t["role"] = "owner"
                if not body.get("p_keep_me_owner"): prof(uid)["role"] = "manager"
            else:
                if t["role"] == "owner" and body["p_role"] != "owner" and sum(1 for a in DB["admin_profiles"] if a["role"] == "owner" and a["status"] == "active") <= 1:
                    return err(route, "23514", "Impossible : il doit toujours rester au moins un principal actif.")
                t["role"] = body["p_role"]
            return respond(route, None)
        return respond(route, None)

    # ── Tables ──
    table = path.rsplit("/", 1)[1]
    if not active_admin(uid) or not mfa_ok(req.headers):
        return respond(route, [] if not single else None, 200 if not single else 406)
    if table == "poster_visuals":
        if req.method == "PATCH":
            v = vis(q["id"][0].split(".", 1)[1]); v.update(body); return respond(route, [])
        data = [dict(v, film=film(v["film_id"])) for v in DB["visuals"]]
        return respond(route, data)
    if table == "films" and req.method == "PATCH":
        film(q["id"][0].split(".", 1)[1]).update(body); return respond(route, [])
    if table == "formats":
        if req.method == "PATCH":
            next(f for f in DB["formats"] if str(f["id"]) == q["id"][0].split(".", 1)[1]).update(body); return respond(route, [])
        if req.method == "POST":
            row = dict(body, id=len(DB["formats"]) + 1, default_price_cents=None, is_active=True); DB["formats"].append(row); return respond(route, row if single else [row], 201)
        return respond(route, DB["formats"])
    if table == "locations":
        if req.method == "POST":
            row = {"id": str(uuid.uuid4()), "name": body["name"], "notes": None, "sort_order": 0, "is_active": True, "created_at": "2026"}
            DB["locations"].append(row); return respond(route, row if single else [row], 201)
        if req.method == "PATCH":
            next(l for l in DB["locations"] if l["id"] == q["id"][0].split(".", 1)[1]).update(body); return respond(route, [])
        return respond(route, DB["locations"])
    if table == "app_settings":
        if req.method == "PATCH":
            if prof(uid)["role"] not in ("owner", "manager"): return respond(route, [])
            if "require_mfa" in body and prof(uid)["role"] != "owner": return err(route, "42501", "Seul le principal peut changer la double authentification obligatoire.")
            DB["app_settings"].update(body); return respond(route, [])
        return respond(route, DB["app_settings"] if single else [DB["app_settings"]])
    if table == "admin_profiles":
        rows = DB["admin_profiles"] if prof(uid)["role"] == "owner" else [prof(uid)]
        return respond(route, rows)
    if table == "stock_movements":
        rows = DB["movements"]
        if "visual_id" in q: rows = [m for m in rows if m["visual_id"] == q["visual_id"][0].split(".", 1)[1]]
        if q.get("reason") == ["eq.stock_in"]:   # statistiques : entrées de stock
            rows = [m for m in rows if m["reason"] == "stock_in" and m["delta"] > 0]
            return respond(route, [{k: m[k] for k in ("visual_id", "film_id", "delta", "created_at")} for m in rows])
        if q.get("reviewed_at") == ["is.null"]:   # sorties sans vente à vérifier
            rows = [m for m in rows if m["delta"] < 0 and m["reason"] not in ("sale", "transfer") and not m.get("reviewed_at")]
        if req.method == "HEAD":
            return respond(route, None, 200, {"content-range": f"*/{len(rows)}"})
        rows = rows[: int(q.get("limit", ["50"])[0])]
        if "sale:sales" in (q.get("select") or [""])[0]:   # montants : principal uniquement (règle RLS)
            owner_ = prof(uid)["role"] in ("owner", "manager")
            rows = [dict(m, sale=next((x for x in DB["sales"] if x["movement_id"] == m["id"]), None) if owner_ else None) for m in rows]
        return respond(route, rows)
    if table == "visual_views":   # règle RLS : principal uniquement
        if prof(uid)["role"] != "owner": return respond(route, [])
        return respond(route, [{"visual_id": k[0], "day": k[1], "views": n} for k, n in DB["views"].items()])
    if table == "push_subscriptions":
        return respond(route, [{k: p[k] for k in ("endpoint", "device", "notify_sales", "notify_reservations")} for p in PUSH.values() if p["user_id"] == uid])
    if table == "sales":
        if prof(uid)["role"] not in ("owner", "manager"): return respond(route, [])   # règle RLS : administrateurs et principal
        rows = DB["sales"]
        for v in q.get("created_at", []):
            op, val = v.split(".", 1)
            rows = [x for x in rows if (x["created_at"] >= val.replace(".000Z", "Z") if op == "gte" else x["created_at"] < val.replace(".000Z", "Z"))]
        mv = {m["id"]: m for m in DB["movements"]}
        return respond(route, [dict(x, movement={k: mv[x["movement_id"]].get(k) for k in ("created_at", "film_title", "film_id", "visual_ref", "visual_id", "format_label", "location_name", "actor_name", "note")}) for x in rows])
    if table == "reservations":
        return respond(route, DB["reservations"])
    if table == "prices":
        if req.method == "POST":
            v = vis(body["visual_id"]); v["prices"] = [p for p in v["prices"] if p["format_id"] != body["format_id"]] + [{"format_id": body["format_id"], "price_cents": body["price_cents"]}]
        return respond(route, [])
    return respond(route, [])


# ───────────────────────── /api simulées ─────────────────────────
TMDB_MOVIE = {"id": 27205, "title": "Inception", "original_title": "Inception", "release_date": "2010-07-16", "overview": "Dom Cobb est un voleur expérimenté…", "genres": ["Action"],
              "runtime": 148, "director": "Christopher Nolan", "poster_path": "/inc-fr1.jpg",
              "posters": [{"file_path": f"/inc-{l}{n}.jpg", "iso_639_1": None if l == "xx" else l, "width": 1000, "height": 1500, "vote_average": 5, "vote_count": 3}
                          for l, n in [("fr", 1), ("fr", 2), ("xx", 1), ("en", 1), ("en", 2), ("de", 1), ("ja", 1)]]}
for p in TMDB_MOVIE["posters"]:
    COLORS[p["file_path"]] = ((20 + len(p["file_path"]) * 7 % 90, 50, 120), "Inception", f"version {p['iso_639_1'] or 'sans texte'}")
SETUP_STATE = {"calls": []}


def handle_api(route: Route):
    req = route.request
    u = urlparse(req.url)
    uid = uid_from(req.headers)
    body = json.loads(req.post_data) if req.post_data else {}
    CALLS.append(("API", u.path, body, uid))
    if uid and not mfa_ok(req.headers):  # les fonctions serveur s'appuient sur is_admin() / is_owner()
        return respond(route, {"error": "Accès réservé aux administrateurs actifs."}, 403)
    if u.path == "/api/config":   # comme le serveur, avec une clé publique de notifications en place
        return respond(route, {"configured": True, "supabaseUrl": SUPA, "supabaseAnonKey": "anon", "pushPublicKey": TEST_VAPID_PUB})
    if u.path == "/api/films-sync":
        if prof(uid)["role"] != "owner": return respond(route, {"error": "Action réservée au principal."}, 403)
        todo = [f for f in DB["films"] if f.get("tmdb_id") and not f.get("tmdb_synced_at")]
        for f in todo[:3]: f.update(tmdb_synced_at=now_iso(), release_date_fr=f["release_date"])
        SYNC_CALLS.append(len(todo[:3]))
        return respond(route, {"ok": True, "updated": len(todo[:3]), "failed": 0, "remaining": max(0, len(todo) - 3)})
    if u.path == "/api/notify":
        if not active_admin(uid): return respond(route, {"error": "Accès réservé aux administrateurs actifs."}, 403)
        NOTIFY_CALLS.append(dict(body, uid=uid))
        mine = sum(1 for p in PUSH.values() if p["user_id"] == uid)
        if body.get("type") == "reservations-test":
            if prof(uid)["role"] not in ("owner", "manager"): return respond(route, {"error": "Action réservée aux administrateurs."}, 403)
            return respond(route, {"ok": True, "sent": mine, "due": 0})
        return respond(route, {"ok": True, "sent": mine if body.get("type") == "test" else 0})
    if u.path == "/api/account":
        if not active_admin(uid): return respond(route, {"error": "Accès réservé"}, 403)
        if body.get("password") != USERS[uid]["password"]: return respond(route, {"error": "Mot de passe actuel incorrect."}, 403)
        return respond(route, {"ok": True})
    if u.path == "/api/tmdb":
        if not active_admin(uid): return respond(route, {"error": "Accès réservé"}, 403)
        qq = parse_qs(u.query)
        if qq["action"][0] == "search":
            return respond(route, {"page": 1, "total_pages": 1, "results": [{"id": 27205, "title": "Inception", "original_title": "Inception", "release_date": "2010-07-16", "poster_path": "/inc-fr1.jpg"},
                                                                          {"id": 157336, "title": "Interstellar", "original_title": "Interstellar", "release_date": "2014-11-05", "poster_path": "/p0a.jpg"}]})
        return respond(route, TMDB_MOVIE)
    if u.path == "/api/maintenance":
        p = prof(uid)
        if not (p and p["status"] == "active" and p["role"] == "owner"): return respond(route, {"error": "Action réservée à l’administrateur principal."}, 403)
        if req.method == "GET": return respond(route, {"enabled": True, "confirmWord": "EFFACER"})
        if body.get("confirm", "").strip().upper() != "EFFACER": return respond(route, {"error": "Tapez EFFACER pour confirmer."}, 400)
        if body.get("password") != USERS[uid]["password"]: return respond(route, {"error": "Mot de passe incorrect."}, 403)
        n = len(DB["movements"])
        if body["scope"] == "history": DB["movements"].clear()
        return respond(route, {"ok": True, "scope": body["scope"], "movements": n, "stocks": 0, "visuals": 0, "films": 0, "photos": 0})
    if u.path == "/api/image":
        if not active_admin(uid): return respond(route, {"error": "Accès réservé"}, 403)
        src = parse_qs(u.query)["src"][0]
        if not src.startswith("https://image.tmdb.org/t/p/"): return respond(route, {"error": "Adresse d’image non autorisée."}, 400)
        ipath = "/" + src.split("/t/p/", 1)[1].split("/", 1)[1]
        if "missing" in ipath: return respond(route, {"error": "Image indisponible."}, 404)
        return route.fulfill(status=200, content_type="image/jpeg", body=poster_jpg(ipath, 185))
    if u.path == "/api/setup":
        if req.method == "GET": return respond(route, {"initialized": bool(DB["admin_profiles"]), "setupEnabled": not DB["admin_profiles"]})
        if body.get("setupCode") != "code-secret-123": return respond(route, {"error": "Code d’initialisation incorrect."}, 403)
        USERS[OWNER]["password"] = body["password"]
        DB["admin_profiles"].append({"user_id": OWNER, "email": body["email"], "display_name": body.get("displayName") or None, "role": "owner", "status": "active",
                                     "invited_at": "2026-11-15T10:00:00Z", "activated_at": "2026-11-15T10:00:00Z", "last_invite_sent_at": None, "disabled_at": None, "created_at": "2026-11-15"})
        return respond(route, {"ok": True})
    if u.path == "/api/admins":
        if not (active_admin(uid) and prof(uid)["role"] == "owner"): return respond(route, {"error": "Action réservée à l’administrateur principal."}, 403)
        if body["action"] == "invite":
            INVITES.append(body)
            DB["admin_profiles"].append({"user_id": LIDO, "email": body["email"], "display_name": None, "role": "manager" if body.get("role") == "manager" else "admin", "status": "invited",
                                         "invited_at": "2026-11-15T11:00:00Z", "activated_at": None, "last_invite_sent_at": "2026-11-15T11:00:00Z", "disabled_at": None, "created_at": "2026-11-16"})
            return respond(route, {"ok": True, "message": f"Invitation envoyée à {body['email']}."})
        if body["action"] == "reset-mfa":
            n = len(FACTORS.get(body["userId"], [])); FACTORS[body["userId"]] = []
            return respond(route, {"ok": True, "removed": n, "message": "Double authentification réinitialisée."})
        if body["action"] in ("disable", "enable"):
            p = prof(body["userId"]); p["status"] = "disabled" if body["action"] == "disable" else "active"
            return respond(route, {"ok": True, "message": "Compte désactivé." if body["action"] == "disable" else "Compte réactivé."})
        return respond(route, {"ok": True, "message": "OK"})
    return respond(route, {"error": "?"}, 404)


def poster_jpg(path, w=342):
    col, title, label = COLORS.get(path, ((90, 90, 90), "Affiche", ""))
    h = int(w * 1.5)
    im = Image.new("RGB", (w, h), col)
    d = ImageDraw.Draw(im)
    for k in range(0, h, 6):
        d.line([(0, k), (w, k)], fill=tuple(max(0, c - int(40 * k / h)) for c in col), width=6)
    d.ellipse([w * .2, h * .18, w * .8, h * .18 + w * .6], outline=(240, 220, 170), width=4)
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf", int(w / 11))
        small = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", int(w / 22))
    except OSError:
        font = small = ImageFont.load_default()
    words, lines, cur = title.upper().split(), [], ""
    for wd in words:
        if len(cur + " " + wd) > 12 and cur: lines.append(cur); cur = wd
        else: cur = (cur + " " + wd).strip()
    lines.append(cur)
    y0 = int(h * .68)
    for ln in lines[:3]:
        d.text((w / 2, y0), ln, fill=(250, 245, 230), font=font, anchor="mm"); y0 += int(w / 9)
    d.text((w / 2, h - w / 12), label.upper(), fill=(230, 210, 160), font=small, anchor="mm")
    b = io.BytesIO(); im.save(b, "JPEG", quality=85)
    return b.getvalue()


def handle_img(route: Route):
    path = "/" + route.request.url.split("/t/p/", 1)[1].split("/", 1)[1]
    if "missing" in path:
        return route.fulfill(status=404, body="")
    # Comme sur le vrai site : lecture « fetch » refusée (CORS / cache) → le PDF doit passer par le relais /api/image
    if route.request.resource_type == "fetch":
        return route.abort("accessdenied")
    route.fulfill(status=200, content_type="image/jpeg", body=poster_jpg(path))


CDN_MAP = [
    (r"@supabase/supabase-js@2\.117\.3/dist/umd/supabase\.js$", "@supabase/supabase-js/dist/umd/supabase.js"),
    (r"pdfmake@0\.2\.23/build/pdfmake\.min\.js$", "pdfmake/build/pdfmake.min.js"),
    (r"pdfmake@0\.2\.23/build/vfs_fonts\.js$", "pdfmake/build/vfs_fonts.js"),
    (r"cropperjs@1\.6\.2/dist/cropper\.min\.js$", "cropperjs/dist/cropper.min.js"),
    (r"cropperjs@1\.6\.2/dist/cropper\.min\.css$", "cropperjs/dist/cropper.min.css"),
    (r"qrcode-generator@1\.4\.4/qrcode\.js$", "qrcode-generator/qrcode.js"),
    (r"@fontsource-variable/(fraunces|manrope|playfair-display)@5\.3\.0/(.+)$", None),
]


def handle_cdn(route: Route):
    url = route.request.url
    for pattern, local in CDN_MAP:
        m = re.search(pattern, url)
        if m:
            p = NM / (local or f"@fontsource-variable/{m.group(1)}/{m.group(2)}")
            if p.exists():
                ct = "text/css" if p.suffix == ".css" else "font/woff2" if p.suffix == ".woff2" else "application/javascript"
                return route.fulfill(status=200, body=p.read_bytes(), headers={"content-type": ct, "access-control-allow-origin": "*"})
    route.fulfill(status=404, body="")


# ───────────────────────── Scénarios ─────────────────────────
errors, checks = [], []


def check(name, cond):
    checks.append((name, bool(cond)))
    print(("  ✓ " if cond else "  ✗ ") + name)


def rpc_calls(name): return [c for c in CALLS if c[1] == f"/rest/v1/rpc/{name}"]


with sync_playwright() as pw:
    browser = pw.chromium.launch()

    def new_page(w, h, mobile, storage=None):
        ctx = browser.new_context(viewport={"width": w, "height": h}, device_scale_factor=2, is_mobile=mobile, has_touch=mobile, locale="fr-FR", accept_downloads=True)
        ctx.route(f"{SUPA}/**", handle_supabase)
        ctx.route_web_socket(re.compile(r"wss://test-projet\.supabase\.co/realtime/v1/websocket.*"), handle_ws)
        ctx.route(re.compile(r".*/api/(tmdb|admins|setup|image|maintenance|account|notify|config|films-sync)(\?.*)?$"), handle_api)
        ctx.route("https://image.tmdb.org/**", handle_img)
        ctx.route("https://cdn.jsdelivr.net/**", handle_cdn)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        return page

    print("\nVitrine publique (mobile)")
    pg = new_page(390, 844, True)
    resp = pg.goto(BASE + "/")
    pg.wait_for_selector("text=Toutes les affiches")
    pg.wait_for_timeout(800)
    check("CSP de production active (en-tête présent)", "default-src 'self'" in (resp.headers.get("content-security-policy") or ""))
    pg.screenshot(path=OUT / "01-vitrine-mobile.png")
    check("nom « Affiches Le Lido » (ancien « Ciné Affiches » remplacé)", pg.title() == "Affiches Le Lido" and pg.locator(".pub-top .wordmark small").inner_text().lower() == "affiches" and pg.locator(".pub-top .wordmark b").inner_text().lower() == "le lido")
    check("thème sombre de la vitrine", pg.evaluate("getComputedStyle(document.body).backgroundColor") == "rgb(12, 10, 8)")
    check("zoom bloqué : viewport sans zoom + gestes à deux doigts annulés", "user-scalable=no" in pg.locator("meta[name=viewport]").get_attribute("content") and pg.evaluate("""() => {
      const ev = new Event('gesturestart', { cancelable: true }); document.dispatchEvent(ev)
      const w = new WheelEvent('wheel', { ctrlKey: true, cancelable: true }); document.dispatchEvent(w)
      return ev.defaultPrevented && w.defaultPrevented && getComputedStyle(document.documentElement).touchAction === 'pan-x pan-y' }"""))
    check("mention TMDB retirée du bas de page", "certifié" not in pg.locator(".pub-foot").inner_text())
    pg.get_by_role("button", name="Crédits").click()
    pg.wait_for_selector("text=n’est ni approuvé ni certifié par TMDB")
    check("mention TMDB conservée dans « Crédits »", pg.get_by_role("dialog").count() == 1)
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(300)
    pg.screenshot(path=OUT / "01b-vitrine-mobile-bas.png", full_page=True)
    check("catalogue affiché (La La Land épuisé absent)", pg.locator("a.pcard").count() >= 8 and pg.get_by_text("La La Land").count() == 0)
    visible = pg.locator("body").inner_text()
    check("aucune quantité ni emplacement affichés", "Réserve" not in visible and "Carton" not in visible and "exemplaire" not in visible)
    check("données publiques sans quantité ni emplacement", not re.search(r"quantity|location|Réserve|Carton", json.dumps(catalog())))
    check("aucun lien vers l’administration dans la vitrine", pg.locator("a[href*='espace-interne']").count() == 0 and "Administration" not in visible)
    pg.get_by_label("Rechercher un film").fill("MARIO")
    pg.wait_for_timeout(350)
    check("recherche « MARIO » → 2 visuels", pg.locator("#pub-count").inner_text() == "2 affiches")
    pg.get_by_label("Rechercher un film").fill("amelie")
    pg.wait_for_timeout(350)
    check("recherche sans accent « amelie »", pg.locator("#pub-count").inner_text() == "1 affiche")
    pg.get_by_label("Rechercher un film").fill("2014")
    pg.wait_for_timeout(350)
    check("recherche par année « 2014 »", pg.locator("#pub-count").inner_text() == "2 affiches")
    pg.get_by_label("Effacer la recherche").click()
    pg.wait_for_timeout(350)
    # Accueil façon plateforme : rangées par thème, films les plus récents d'abord
    rows = pg.locator("#pub-rows .vrow")
    row_keys = [rows.nth(i).get_attribute("data-row") for i in range(rows.count())]
    order = ["upcoming", "recent", "new"]
    check(f"vitrine : rangées thématiques dans l’ordre ({', '.join(row_keys)})", [k for k in row_keys if k in order] == [k for k in order if k in row_keys] and all(row_keys.index("new") < row_keys.index(k) for k in row_keys if k.startswith("genre:")))
    check("vitrine : rangées « Dernières arrivées » et par genre", "new" in row_keys and any(k.startswith("genre:") for k in row_keys))
    first_grid = pg.locator("#pub-results a.pcard").first.get_attribute("aria-label")
    check("tri par défaut : films les plus récents d’abord (Dune 2024)", first_grid.startswith("Dune"))
    pg.screenshot(path=OUT / "01c-vitrine-rangees.png", full_page=True)
    genre_row = next(k for k in row_keys if k.startswith("genre:"))
    gname = genre_row.split(":", 1)[1]
    pg.locator(f".vrow[data-row='{genre_row}'] [data-more]").click()
    pg.wait_for_timeout(400)
    n_genre = sum(1 for v in catalog() if gname in (v["genres"] or []))
    check(f"« Tout voir » d’une rangée → grille du genre {gname} ({n_genre})", pg.locator("#pub-count").inner_text() == f"{n_genre} affiche{'s' if n_genre > 1 else ''}" and pg.locator("#pub-rows").is_hidden() and "genre=" in pg.url)
    pg.go_back(); pg.wait_for_timeout(500)
    check("retour arrière : rangées de nouveau affichées", pg.locator("#pub-rows").is_visible() and "genre=" not in pg.url)
    # Panneau Filtres : genre + format combinés
    pg.get_by_role("button", name="Filtres").click()
    fp = pg.get_by_role("dialog", name="Filtres")
    check("panneau Filtres : genres, périodes, formats avec le nombre d’affiches", fp.locator("[data-k='genres']").count() >= 3 and fp.locator("[data-k='periods']").count() >= 2 and fp.locator("[data-k='formats']").count() == 2)
    pg.screenshot(path=OUT / "01d-filtres.png")
    fp.locator("[data-k='formats'][data-v='large']").click()
    fp.locator("[data-apply]").click()
    pg.wait_for_timeout(350)
    check("filtre grand format", pg.locator("#pub-count").inner_text() == "2 affiches")
    check("tri + filtre combinés (Dune d’abord… absent du grand format → Mario 2023)", "Mario" in pg.locator("#pub-results a.pcard").first.get_attribute("aria-label"))
    pg.select_option("#pub-sort", "title-asc")
    pg.wait_for_timeout(250)
    check("état conservé dans l’adresse", "format=large" in pg.url and "tri=title-asc" in pg.url and pg.locator("#pub-fcount").inner_text() == "1")
    pg.get_by_role("button", name="Filtres").click()
    fp = pg.get_by_role("dialog", name="Filtres")
    fp.locator("[data-k='genres'][data-v='Science-Fiction']").click()
    want = sum(1 for v in catalog() if "Science-Fiction" in (v["genres"] or []) and any(f["code"] == "large" for f in v["formats"]))
    check("panneau Filtres : nombre de résultats annoncé avant de valider", (f"Voir {want} affiche" in fp.locator("[data-apply]").inner_text()) if want else fp.locator("[data-apply]").is_disabled())
    fp.get_by_role("button", name="Tout effacer").click()
    fp.locator("[data-apply]").click(); pg.wait_for_timeout(300)
    check("filtres effacés : tout le catalogue", pg.locator("#pub-fcount").is_hidden() and "format=" not in pg.url)
    pg.select_option("#pub-sort", "release-desc"); pg.wait_for_timeout(200)
    pg.locator("a.pcard[href^='/affiche/vis-0a']").first.click()
    pg.wait_for_selector(".detail")
    pg.wait_for_timeout(500)
    check("fiche : adresse /affiche/…", "/affiche/vis-0a" in pg.url)
    check("fiche : autres visuels du film", pg.get_by_text("Autres affiches de ce film · 1").count() == 1)
    check("fiche : formats avec « Disponible », référence", pg.locator(".menu-prices .avail-word", has_text="Disponible").count() >= 1 and pg.locator(".ref-card .code").count() == 1 and pg.get_by_text("Grand format").count() >= 1)
    check("fiche : aucun prix sur la vitrine en ligne", "€" not in pg.locator("body").inner_text())
    pg.screenshot(path=OUT / "02-fiche-mobile.png")
    pg.locator("[data-act=zoom]").click()
    check("agrandissement plein écran", pg.locator(".lightbox").count() == 1)
    pg.keyboard.press("Escape")
    pg.go_back()
    pg.wait_for_timeout(300)
    check("bouton précédent du navigateur → fiche fermée", pg.locator(".detail").count() == 0 and "/affiche/" not in pg.url)
    pg.go_forward()
    pg.wait_for_timeout(400)
    check("bouton suivant → fiche rouverte", pg.locator(".detail").count() == 1)
    pg.reload()
    pg.wait_for_selector(".detail")
    check("lien direct / actualisation d’une fiche", pg.locator(".detail h2").inner_text().startswith("Interstellar"))

    print("\nAdministration : adresse privée et initialisation")
    ad = new_page(390, 844, True)
    r = ad.goto(BASE + "/espace-interne")
    ad.wait_for_selector("text=Se connecter")
    check("/espace-interne : page de connexion sans session", ad.locator("h1").inner_text() == "Connexion" and ad.locator(".auth .wordmark").count() == 1)
    check("non-indexation : en-tête X-Robots-Tag", "noindex" in (r.headers.get("x-robots-tag") or ""))
    check("non-indexation : balise robots", ad.locator("#meta-robots").get_attribute("content").startswith("noindex"))
    ad.wait_for_timeout(500)
    check("lien de première installation proposé (aucun administrateur)", ad.get_by_text("Première installation").count() == 1)
    ad.screenshot(path=OUT / "03-connexion.png")
    ad.get_by_text("Première installation").click()
    ad.wait_for_selector("text=Créer le compte principal")
    ad.screenshot(path=OUT / "04-initialisation.png")
    ad.get_by_label("Code d’initialisation", exact=False).fill("mauvais-code")
    ad.get_by_label("Votre nom").fill("Matthias")
    ad.get_by_label("Votre adresse e-mail").fill("matthias.perso@exemple.fr")
    ad.get_by_label("Mot de passe", exact=True).fill("MonMotDePasse1")
    ad.get_by_label("Confirmer le mot de passe").fill("MonMotDePasse1")
    ad.get_by_role("button", name="Créer le compte principal").click()
    ad.wait_for_selector("text=Code d’initialisation incorrect")
    check("code d’initialisation erroné refusé", True)
    ad.get_by_label("Code d’initialisation", exact=False).fill("code-secret-123")
    ad.get_by_role("button", name="Créer le compte principal").click()
    ad.wait_for_selector("text=Compte principal créé")
    check("Test 1 : compte principal personnel créé", prof(OWNER) and prof(OWNER)["role"] == "owner")
    ad.get_by_label("Mot de passe", exact=True).fill("MonMotDePasse1")
    ad.get_by_label("Afficher le mot de passe").click()
    check("afficher / masquer le mot de passe", ad.get_by_label("Mot de passe", exact=True).get_attribute("type") == "text")
    ad.get_by_role("button", name="Se connecter").click()
    print("\nDouble authentification (première connexion)")
    ad.wait_for_selector("text=Sécurisez votre compte")
    check("double authentification imposée à la première connexion, avant tout accès aux données",
          not any(c[0] == "GET" and c[1].startswith("/rest/v1/") and not c[1].startswith("/rest/v1/rpc") for c in CALLS))
    direct = ad.get_by_role("link", name="Ajouter à mon application d’authentification")
    check("téléphone : bouton direct vers l’application d’authentification (otpauth)", (direct.get_attribute("href") or "").startswith("otpauth://totp/"))
    check("clé de secours affichée en groupes de 4", "JBSW Y3DP" in ad.locator("[data-key]").inner_text())
    ad.wait_for_timeout(500); ad.screenshot(path=OUT / "04b-double-authentification.png", full_page=True)
    ad.locator("#mfa-new").fill("000000")
    ad.get_by_role("button", name="Activer la double authentification").click()
    ad.wait_for_selector("text=Code incorrect ou expiré")
    check("code faux refusé", not any(f["status"] == "verified" for f in FACTORS.get(OWNER, [])))
    ad.locator("#mfa-new").fill(MFA_CODE)
    ad.get_by_role("button", name="Activer la double authentification").click()
    ad.get_by_role("heading", name="Tableau de bord").wait_for()
    check("bon code : double authentification activée, accès au tableau de bord", sum(f["status"] == "verified" for f in FACTORS[OWNER]) == 1)
    ad.wait_for_timeout(400)
    check("Test 1 : tableau de bord après connexion", ad.locator(".stat b").first.inner_text() == "29")
    check("statistiques : 7 références, 1 épuisée", ad.locator(".stat b").nth(1).inner_text() == "7" and ad.locator(".stat b").nth(3).inner_text() == "1")
    ad.screenshot(path=OUT / "05-tableau-de-bord.png", full_page=True)

    print("\nVente rapide (Test 7) et rupture (Test 8)")
    # Régression : toucher le champ de recherche ne doit ouvrir aucune fenêtre « Retirer du stock »
    ad.get_by_label("Rechercher dans le stock").click()
    ad.wait_for_timeout(300)
    check("toucher la recherche (tableau de bord) n’ouvre aucune fenêtre", ad.locator('[role="dialog"]').count() == 0)
    ad.goto(BASE + "/espace-interne/stock")
    ad.get_by_label("Rechercher dans le stock").click()
    ad.wait_for_timeout(300)
    check("toucher la recherche (page Stock) n’ouvre aucune fenêtre", ad.locator('[role="dialog"]').count() == 0)
    ad.get_by_label("Rechercher dans le stock").fill("dune")
    ad.wait_for_timeout(300)
    check("recherche sur la page Stock utilisable", ad.locator(".vcard").count() >= 1 and ad.locator('[role="dialog"]').count() == 0)
    ad.goto(BASE + "/espace-interne")
    ad.get_by_role("heading", name="Tableau de bord").wait_for()
    ad.get_by_label("Rechercher dans le stock").fill("mario")
    ad.wait_for_timeout(300)
    check("recherche rapide « mario » → 2 cartes", ad.locator("[data-results] .vcard").count() == 2)
    ad.get_by_label("Retirer un exemplaire (Grand format, Carton 2)").first.click()
    ad.wait_for_selector("text=Retirer du stock")
    ad.screenshot(path=OUT / "06-retrait.png")
    ad.get_by_role("button", name="Vente", exact=True).click()
    sd = ad.get_by_role("dialog", name="Vente")
    sd.locator("#sl-price").wait_for()
    shown_price = sd.locator("#sl-price").input_value()
    check("vente : client par défaut, aucun moyen de paiement présélectionné", sd.get_by_role("radio", name="Client").get_attribute("aria-checked") == "true"
          and sd.locator('[data-seg="payment"] [aria-checked="true"]').count() == 0)
    sd.get_by_role("button", name="Enregistrer la vente").click()
    ad.locator(".toast", has_text="Choisissez le paiement").wait_for()
    check("vente : paiement obligatoire (rien enregistré sans)", not SALE_CALLS)
    sd.get_by_role("radio", name="Espèces").click()
    ad.wait_for_timeout(150); ad.screenshot(path=OUT / "06b-vente.png")
    sd.get_by_role("button", name="Enregistrer la vente").click()
    ad.locator(".toast", has_text="Vente enregistrée").last.wait_for()
    sale = SALE_CALLS[-1]
    expected = list_price(sale["p_visual_id"], 2)
    check("vente : prix de l’affiche proposé par défaut", parse_eur(shown_price) == expected and expected)
    check("Test 7 : −1 au bon format et emplacement, vente au prix prévu, espèces", sale["p_quantity"] == 1 and sale["p_format_id"] == 2 and sale["p_location_id"] == "loc-c2"
          and sale["p_unit_price_cents"] == expected and sale["p_payment"] == "cash" and sale["p_buyer"] == "customer" and sale["p_price_note"] is None)
    check("Test 7 : historique mis à jour + montant enregistré", DB["movements"][0]["reason"] == "sale" and DB["movements"][0]["quantity_after"] == 3 and DB["sales"][0]["total_cents"] == expected)
    # Rupture : vider Dune (3 exemplaires en Réserve A)
    ad.get_by_label("Rechercher dans le stock").fill("dune")
    ad.wait_for_timeout(300)
    ad.get_by_label("Retirer un exemplaire (Petit format, Réserve A)").first.click()
    ad.get_by_label("Augmenter : Quantité à retirer").click()
    ad.get_by_label("Augmenter : Quantité à retirer").click()
    ad.get_by_role("button", name="Vente", exact=True).click()
    sd = ad.get_by_role("dialog", name="Vente")
    sd.get_by_role("radio", name="Employé").click()
    sd.locator("#sl-price").fill("5")
    sd.get_by_role("radio", name="Carte").click()
    check("vente : 3 × 5 € = 15 € affiché, motif du prix demandé", "15,00" in sd.locator("[data-total]").inner_text() and sd.locator("#sl-why").is_visible())
    sd.get_by_role("button", name="Enregistrer la vente").click()
    ad.locator(".toast", has_text="indiquez pourquoi").wait_for()
    sd.locator("#sl-why").fill("Prix employé")
    ad.screenshot(path=OUT / "06c-vente-prix-modifie.png")
    sd.get_by_role("button", name="Enregistrer la vente").click()
    ad.locator(".toast", has_text="Vente enregistrée").last.wait_for()
    check("vente employé à prix modifié : motif et écart enregistrés", DB["sales"][0]["quantity"] == 3 and DB["sales"][0]["total_cents"] == 1500 and DB["sales"][0]["buyer"] == "employee"
          and DB["sales"][0]["payment"] == "card" and DB["sales"][0]["price_note"] == "Prix employé" and DB["sales"][0]["list_price_cents"] not in (None, 500))
    ad.wait_for_timeout(300)
    check("Test 8 : reste dans l’administration, statut « Épuisée »", ad.locator("[data-results] .badge.danger", has_text="Épuisée").count() == 1)
    check("Test 8 : disparu de la vitrine", not any(v["title"].startswith("Dune") for v in catalog()))
    ad.get_by_role("button", name="Remettre en stock").click()
    ad.wait_for_selector("text=Ajouter au stock")
    ad.get_by_role("button", name="Ajouter au stock").click()
    ad.wait_for_selector("text=Entrée de stock : +1")
    check("Test 9 : retour en stock → de nouveau visible publiquement", any(v["title"].startswith("Dune") for v in catalog()))

    print("\nAjout d’une affiche TMDB (Tests 4 et 6)")
    ad.goto(BASE + "/espace-interne/ajouter")
    ad.get_by_label("Rechercher un film sur TMDB").fill("Incep")
    ad.wait_for_selector("text=Résultats TMDB")
    ad.wait_for_timeout(400)
    ad.screenshot(path=OUT / "07-ajout-recherche.png")
    ad.locator("[data-tmdb='27205']").click()
    ad.wait_for_selector("text=Affiches françaises")
    ad.wait_for_timeout(600)
    check("galerie : FR, sans texte, anglais (pas seulement l’affiche principale)", all(ad.get_by_text(t).count() for t in ["Affiches françaises", "Affiches sans texte", "Affiches anglaises"]))
    check("galerie : autres langues repliées puis visibles", ad.get_by_text("Voir les autres langues (2 visuels, 2 langues)").count() == 1)
    ad.get_by_text("Voir les autres langues").click()
    check("galerie : Allemand et Japonais", ad.get_by_text("Langue : Allemand").count() == 1 and ad.get_by_text("Langue : Japonais").count() == 1)
    ad.screenshot(path=OUT / "08-galerie.png", full_page=True)
    ad.locator("[data-zoom='/inc-fr2.jpg']").click()
    ad.get_by_role("button", name="Choisir ce visuel", exact=True).click()
    ad.wait_for_selector("text=Quantités et emplacements")
    check("ajout : toutes les quantités à 0 au départ", all(ad.locator(f"[data-line='{i}'] input").input_value() == "0" for i in range(ad.locator("[data-line]").count())))
    n_before = len(rpc_calls("create_poster"))
    ad.get_by_role("button", name=re.compile("Enregistrer l’affiche")).click()
    ad.wait_for_selector("text=Indiquez au moins 1 exemplaire")
    check("ajout : impossible d’enregistrer sans exemplaire", len(rpc_calls("create_poster")) == n_before)
    ad.get_by_label("Augmenter : Quantité ligne 1").click()
    ad.get_by_label("Augmenter : Quantité ligne 1").click()
    ad.locator("[data-line='1'] [data-l-loc]").select_option("loc-c2")
    ad.get_by_label("Augmenter : Quantité ligne 2").click()
    ad.get_by_role("button", name="Ajouter une ligne (autre emplacement)").click()
    ad.locator("[data-line='2'] [data-l-format]").select_option("2")
    ad.locator("[data-line='2'] [data-l-loc]").select_option("loc-a")
    ad.get_by_label("Augmenter : Quantité ligne 3").click()
    ad.wait_for_timeout(200)
    ad.screenshot(path=OUT / "09-formulaire.png", full_page=True)
    ad.get_by_role("button", name=re.compile("Enregistrer l’affiche · 4 ex.")).click()
    ad.wait_for_selector("text=Ajouter un autre visuel de ce film")
    p = rpc_calls("create_poster")[-1][2]["p"]
    check("Test 4 : informations du film récupérées automatiquement", p["film"]["tmdb_id"] == 27205 and p["film"]["director"] == "Christopher Nolan")
    check("Test 4 : visuel exact choisi", p["visual"]["tmdb_file_path"] == "/inc-fr2.jpg")
    check("Test 4 : formats et plusieurs emplacements", sorted((l["format_id"], l["location_id"], l["quantity"]) for l in p["stock"]) == [(1, "loc-a", 2), (2, "loc-a", 1), (2, "loc-c2", 1)])
    check("Test 4 : l’affiche apparaît dans la vitrine", any(v["title"] == "Inception" for v in catalog()))
    ad.screenshot(path=OUT / "10-enregistree.png")
    ad.get_by_role("button", name="Ajouter un autre visuel de ce film").click()
    ad.wait_for_selector("text=Affiches françaises")
    check("Test 6 : « autre visuel » → galerie directe, visuel déjà en stock signalé", ad.locator(".gtile .owned").count() == 1)
    ad.locator("[data-pick='/inc-fr2.jpg']").click()
    ad.wait_for_selector("text=Visuel déjà enregistré")
    check("doublon : proposition d’ajouter du stock", ad.get_by_role("button", name="Ajouter du stock").count() == 1)
    ad.get_by_role("button", name="Annuler").click()
    ad.locator("[data-pick='/inc-xx1.jpg']").click()
    ad.get_by_label("Augmenter : Quantité ligne 1").click()
    ad.get_by_role("button", name=re.compile("Enregistrer l’affiche")).click()
    ad.wait_for_selector("text=Ajouter un autre visuel de ce film")
    inc = [v for v in DB["visuals"] if v["film_id"] == DB["visuals"][-1]["film_id"]]
    check("Test 6 : deux visuels, un seul film, stocks indépendants", len(inc) == 2 and len({v["film_id"] for v in inc}) == 1 and sum(s["quantity"] for s in inc[1]["stocks"]) == 1)

    print("\nPhoto personnelle (Test 5)")
    ad.get_by_role("button", name="Ajouter un autre visuel de ce film").click()
    ad.wait_for_selector("text=Visuel introuvable")
    ad.get_by_text("Visuel introuvable ? Ajouter ma propre affiche").click()
    ad.wait_for_selector("text=Prendre une photo")
    check("prise de vue : appareil photo du téléphone proposé", ad.locator("input[capture=environment]").count() == 1)
    photo = Image.new("RGB", (1200, 1700), (180, 40, 60)); ImageDraw.Draw(photo).rectangle([100, 100, 1100, 1600], outline=(255, 230, 180), width=30)
    buf = io.BytesIO(); photo.save(buf, "JPEG"); (OUT / "photo-test.jpg").write_bytes(buf.getvalue())
    ad.locator("input[data-file]").set_input_files(str(OUT / "photo-test.jpg"))
    ad.wait_for_selector(".cropper-container", timeout=15000)
    ad.wait_for_timeout(500)
    ad.screenshot(path=OUT / "11-recadrage.png")
    ad.get_by_label("Pivoter à droite").click()
    ad.get_by_label("Pivoter à gauche").click()
    ad.get_by_role("button", name="Valider le cadrage").click()
    ad.wait_for_selector("text=Photo personnelle")
    ad.get_by_label("Augmenter : Quantité ligne 1").click()
    ad.get_by_role("button", name=re.compile("Enregistrer l’affiche")).click()
    ad.wait_for_selector("text=Ajouter un autre visuel de ce film")
    p = rpc_calls("create_poster")[-1][2]["p"]
    files = list(DB["files"].items())
    check("Test 5 : photo + miniature envoyées (JPEG compressé)", len(files) == 2 and all(b[:2] == b"\xff\xd8" for _, b in files) and max(len(b) for _, b in files) < 600_000)
    full = Image.open(io.BytesIO(next(b for k, b in files if k.endswith("full.jpg"))))
    check("Test 5 : recadrage 2:3 et taille ≤ 1600 px", abs(full.width / full.height - 2 / 3) < 0.02 and max(full.size) <= 1600)
    check("Test 5 : infos TMDB du film conservées, seul le visuel est personnel", p["visual"]["source"] == "photo" and "id" in p["film"])
    check("Test 5 : visible dans le catalogue", any(v["source"] == "photo" for v in catalog()))

    print("\nFiche, déplacement (Test 10) et correction")
    ad.goto(BASE + "/espace-interne/affiche/vis-0a")
    ad.wait_for_selector("text=Visuels de ce film")
    ad.wait_for_timeout(400)
    ad.locator(".sline", has_text="Carton 2").get_by_role("button", name="Déplacer").click()
    ad.wait_for_selector("text=Déplacer des exemplaires")
    ad.get_by_label("Diminuer : Quantité à déplacer").click()
    ad.locator("[data-locpick='to'] [data-loc='loc-a']").click()
    ad.get_by_role("dialog", name="Déplacer des exemplaires").get_by_role("button", name="Déplacer", exact=True).click()
    ad.wait_for_selector("text=3 exemplaires déplacés")
    t = rpc_calls("transfer_stock")[-1][2]
    v0 = vis("vis-0a")
    large = {s["location_id"]: s["quantity"] for s in v0["stocks"] if s["format_id"] == 2}
    check("Test 10 : 3 affiches déplacées du carton vers la réserve", t["p_quantity"] == 3 and t["p_from_location_id"] == "loc-c2" and t["p_to_location_id"] == "loc-a")
    check("Test 10 : total identique (4), quantités par emplacement à jour", large == {"loc-c2": 1, "loc-a": 3})
    check("Test 10 : historique « Transfert d’emplacement »", DB["movements"][0]["reason"] == "transfer" and DB["movements"][1]["reason"] == "transfer")
    ad.locator(".sline", has_text="Réserve A").first.get_by_role("button", name="Corriger").click()
    ad.get_by_label("Augmenter : Quantité comptée").click()
    ad.get_by_role("button", name="Enregistrer la correction").click()
    ad.wait_for_selector("text=Quantité corrigée")
    check("correction d’inventaire", rpc_calls("set_stock_quantity")[-1][2]["p_quantity"] == 4)
    ad.screenshot(path=OUT / "12-fiche-mobile.png", full_page=True)

    print("\nAffiches à venir et réservations clients")
    soon = day_shift(6)
    ad.goto(BASE + "/espace-interne/affiche/vis-3a"); ad.wait_for_selector("text=Réservations clients")
    ad.locator("#v-from").fill(soon)
    ad.locator(".toast", has_text="En vente à partir du").wait_for()
    check("date de mise en vente enregistrée", vis("vis-3a").get("available_from") == soon)
    ad.wait_for_selector("text=En vente dès le")
    check("fiche avec réservations : pas de débordement horizontal sur téléphone", ad.evaluate("innerWidth") == 390)
    ad.get_by_role("button", name="Réserver pour un client").click()
    dlg = ad.get_by_role("dialog", name="Réserver pour un client")
    check("civilité : menu déroulant devant le nom, « M. » par défaut", dlg.get_by_label("Civilité (facultatif)").input_value() == "M.")
    dlg.get_by_label("Nom du client").fill("Jean Dupont")
    dlg.screenshot(path=OUT / "17b-reserver-client.png")
    dlg.get_by_label("Téléphone").fill("06 12 34 56 78")
    dlg.get_by_role("button", name="Enregistrer la réservation").click()
    ad.locator(".toast", has_text="Réservation n° 1 enregistrée").wait_for()
    r1 = DB["reservations"][0]
    check("réservation enregistrée (civilité facultative, téléphone nettoyé)", r1["customer_phone"] == "0612345678" and r1["customer_name"] == "M. Jean Dupont")
    ad.wait_for_timeout(400)
    txt = ad.locator("body").inner_text()
    check("numéro du client masqué par défaut", "06 •• •• 56 78" in txt and "06 12 34 56 78" not in txt)
    check("civilité affichée devant le nom", "M. Jean Dupont" in txt)
    ad.get_by_role("button", name="Afficher le numéro").click()
    check("numéro affiché à la demande, avec lien d’appel", ad.locator("a[href='tel:0612345678']").count() == 1)
    check("exemplaire réservé signalé sur la ligne de stock", ad.get_by_text("1 réservé").count() >= 1)
    ad.screenshot(path=OUT / "17-reservation-fiche.png", full_page=True)
    ad.locator("button[data-qty=minus]").first.click()
    check("vente impossible avant la date de mise en vente", ad.get_by_role("dialog").get_by_role("button", name=re.compile("^Vente")).is_disabled())
    ad.keyboard.press("Escape"); ad.wait_for_timeout(300)
    pg.goto(BASE + "/"); pg.wait_for_selector("text=Toutes les affiches"); pg.wait_for_timeout(500)
    card = pg.locator("a.pcard[href^='/affiche/vis-3a']").first
    ctext = card.inner_text()
    check("vitrine : affiche à venir avec badge « Bientôt », date et réservation en caisse", "BIENTÔT" in ctext.upper() and "DÈS LE" in ctext.upper() and "Réservation possible en caisse" in ctext)
    check("vitrine : rangée « Bientôt disponibles »", pg.locator(".vrow[data-row='upcoming'] a.pcard[href^='/affiche/vis-3a']").count() == 1)
    check("vitrine : aucune donnée de réservation transmise", "Dupont" not in json.dumps(catalog()) and "0612345678" not in json.dumps(catalog()))
    card.scroll_into_view_if_needed(); pg.screenshot(path=OUT / "03b-vitrine-bientot.png")
    card.click(); pg.wait_for_selector("text=Réservation possible dès maintenant en caisse"); pg.wait_for_timeout(400)
    pg.screenshot(path=OUT / "03c-fiche-bientot.png")
    pg.keyboard.press("Escape")

    ad.goto(BASE + "/espace-interne/reservations"); ad.wait_for_selector("text=Pas encore en vente")
    check("page Réservations : en attente de la date de mise en vente", ad.get_by_role("button", name="Retirée · vendre").count() == 0)
    # Trois jours plus tard, l'affiche est en vente depuis hier
    r1["created_at"] = (datetime.datetime.utcnow() - datetime.timedelta(days=3)).strftime("%Y-%m-%dT%H:%M:%SZ")
    vis("vis-3a")["available_from"] = day_shift(-1)
    ad.reload(); ad.wait_for_selector("text=Client à prévenir")
    check("affiche arrivée en vente : « Client à prévenir »", ad.locator("[data-nav=reservations] .nav-count").first.text_content() == "1")
    ad.get_by_role("button", name="Client prévenu").click(); ad.locator(".toast", has_text="Client prévenu").wait_for()
    check("client prévenu : noté", bool(r1["notified_at"]))
    ad.get_by_role("button", name="Retirée · vendre").click()
    rd = ad.get_by_role("dialog")
    check("retrait d’une réservation : écran de vente (prix + paiement)", rd.locator("#sl-price").count() == 1 and "n° 1" in rd.inner_text())
    rd.get_by_role("radio", name="Carte").click()
    rd.get_by_role("button", name="Enregistrer la vente").click()
    ad.locator(".toast", has_text="vente enregistrée").last.wait_for()
    mv = DB["movements"][0]
    check("retrait : vente enregistrée ; l’historique ne contient ni nom ni téléphone", r1["status"] == "sold" and mv["reason"] == "sale" and mv["note"] == "Réservation n° 1" and "Dupont" not in json.dumps(mv))
    check("retrait : montant de la réservation enregistré (carte)", DB["sales"][0]["movement_id"] == mv["id"] and DB["sales"][0]["payment"] == "card" and DB["sales"][0]["quantity"] == r1["quantity"])
    ad.get_by_role("button", name="Nouvelle réservation").click()
    nd = ad.get_by_role("dialog", name="Nouvelle réservation")
    nd.get_by_label("Rechercher l’affiche à réserver").fill("chihiro")
    nd.locator("[data-pick]").first.click()
    dlg = ad.get_by_role("dialog", name="Réserver pour un client")
    dlg.get_by_label("Civilité (facultatif)").select_option("Mme")
    dlg.get_by_label("Nom du client").fill("Marie Martin")
    dlg.get_by_label("Téléphone").fill("+33 6 11 11 11 11")
    dlg.get_by_role("button", name="Enregistrer la réservation").click()
    ad.locator(".toast", has_text="Réservation n° 2 enregistrée").wait_for()
    r2 = DB["reservations"][0]
    check("civilité « Mme » choisie dans le menu", r2["customer_name"] == "Mme Marie Martin")
    r2["created_at"] = (datetime.datetime.utcnow() - datetime.timedelta(days=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    ad.goto(BASE + "/espace-interne"); ad.get_by_role("heading", name="Tableau de bord").wait_for()
    ad.wait_for_selector("text=délai(s) dépassé(s)")
    check("tableau de bord : alerte sur les réservations en retard", ad.locator(".todo-card").count() == 1)
    ad.goto(BASE + "/espace-interne/reservations"); ad.wait_for_selector("text=Délai dépassé")
    ad.wait_for_timeout(500); ad.screenshot(path=OUT / "18-reservations.png", full_page=True)
    ad.get_by_role("button", name="Annuler et remettre en vente").click()
    ad.get_by_role("dialog").get_by_role("button", name="Annuler la réservation").click()
    ad.locator(".toast", has_text="Réservation annulée").wait_for()
    check("délai dépassé : annulation, exemplaire remis en vente", r2["status"] == "cancelled")
    ad.get_by_role("radio", name=re.compile("^Terminées")).click()
    ad.get_by_role("button", name="Effacer les données du client maintenant").first.click()
    ad.get_by_role("dialog").get_by_role("button", name="Effacer", exact=True).click()
    ad.locator(".toast", has_text="Données du client effacées").wait_for()
    check("effacement immédiat des données d’un client", sum(1 for r in DB["reservations"] if r["purged_at"] and r["customer_phone"] is None) == 1)

    print("\nVitrine en direct")
    pg.goto(BASE + "/"); pg.wait_for_selector("text=Toutes les affiches"); pg.wait_for_timeout(1500)
    check("vitrine abonnée au canal privé « vitrine »", any("realtime:vitrine" in j for _, j in SOCKETS))
    pg.evaluate("window.__sansRechargement = true")
    calls_before = sum(1 for c in CALLS if c[1] == "/rest/v1/rpc/get_public_catalog")
    target = pg.evaluate("""[...document.querySelectorAll('#pub-results a.pcard')].find(a => !a.querySelector('.ribbon')).getAttribute('href').split('/')[2].split('?')[0]""")
    card4 = pg.locator(f"#pub-results a.pcard[href^='/affiche/{target}']").first
    check("avant : affiche en vente sur la vitrine", card4.count() == 1 and card4.locator(".ribbon", has_text="Bientôt").count() == 0)
    ad.goto(BASE + "/espace-interne/affiche/" + target); ad.wait_for_selector("text=Réservations clients")
    t0 = time.time()
    ad.locator("#v-from").fill(day_shift(4))
    ad.locator(".toast", has_text="En vente à partir du").wait_for()
    pg.locator(f"#pub-results a.pcard[href^='/affiche/{target}'] .ribbon", has_text="Bientôt").first.wait_for(timeout=6000)
    delay = time.time() - t0
    check(f"changement côté administration visible sur la vitrine sans recharger ({delay:.1f} s)", delay < 5 and pg.evaluate("window.__sansRechargement === true"))
    pg.wait_for_timeout(2500)
    n_refresh = sum(1 for c in CALLS if c[1] == "/rest/v1/rpc/get_public_catalog") - calls_before
    check(f"signaux regroupés : {n_refresh} rechargement(s) du catalogue pour une modification", 1 <= n_refresh <= 2)
    ad.get_by_role("button", name="En vente dès maintenant").click()
    pg.locator(f"#pub-results a.pcard[href^='/affiche/{target}'] .ribbon", has_text="Bientôt").first.wait_for(state="detached", timeout=6000)
    check("retour en vente immédiate : vitrine mise à jour en direct", True)

    print("\nRéglages, QR code, inventaire PDF (Test 11)")
    ad.goto(BASE + "/espace-interne/reglages")
    ad.wait_for_selector("text=QR code de la vitrine")
    ad.wait_for_selector("[data-qr] svg", timeout=10000)
    ad.locator("#st-pickup").fill("14")
    ad.locator("[data-resa-settings] button[type=submit]").click()
    ad.locator(".toast", has_text="Réglages des réservations enregistrés").wait_for()
    check("délai de retrait modifiable dans les réglages", DB["app_settings"]["pickup_days"] == 14)
    check("double authentification : activée sur mon compte", ad.locator("[data-mfa-card] .badge", has_text="Activée").count() == 1)
    check("QR code de la vitrine généré", ad.locator("[data-qr] svg").count() == 1)
    with ad.expect_download() as dl:
        ad.get_by_role("button", name="Affichette à imprimer (PDF)").click()
    (OUT / "affichette-qr.pdf").write_bytes(Path(dl.value.path()).read_bytes())

    print("\nLogo du cinéma : « AFFICHES » conservé, taille réglable")
    ad.locator("[data-logo-file]").set_input_files(str(Path(__file__).parent / "fixtures" / "logo-transparent.png"))
    ad.locator(".toast", has_text="Logo mis à jour").wait_for()
    ad.wait_for_selector("[data-logo-preview] img")
    import io
    from PIL import Image as PILImage
    lp = DB["app_settings"]["logo_path"]
    lim = PILImage.open(io.BytesIO(DB["files"][lp]))
    check("logo envoyé : transparence conservée, marges retirées, 1600 px maximum", lim.mode == "RGBA" and max(lim.size) == 1600 and lim.getpixel((0, 0))[3] < 40
          and lim.getchannel("A").getbbox()[0] <= 20)
    check("réglages : aperçu sur fond noir avec « Affiches » au-dessus du logo", ad.locator("[data-logo-preview] .wordmark.has-logo small", has_text="Affiches").count() == 1)
    h100 = ad.locator("[data-logo-preview] img").bounding_box()["height"]
    ad.locator("#st-logo-size").fill("150")
    ad.locator(".toast", has_text="Taille du logo : 150 %").wait_for()
    h150 = ad.locator("[data-logo-preview] img").bounding_box()["height"]
    check(f"taille du logo réglable (aperçu {h100:.0f} → {h150:.0f} px, enregistrée à 150 %)", DB["app_settings"]["logo_scale"] == 150 and 1.4 < h150 / h100 < 1.6)
    ad.screenshot(path=OUT / "35-reglages-logo.png")
    pg.goto(BASE + "/"); pg.wait_for_selector("#pub-brand .wordmark.has-logo img")
    pg.wait_for_function("() => { const i = document.querySelector('#pub-brand img'); return i && i.complete && i.naturalWidth > 0 }")
    lab = pg.locator("#pub-brand .wordmark small")
    check("vitrine : « AFFICHES » toujours affiché au-dessus du logo, doré du logo, même police", lab.inner_text().strip().lower() == "affiches"
          and lab.evaluate("e => getComputedStyle(e).color") == "rgb(173, 134, 87)" and "Playfair" in lab.evaluate("e => getComputedStyle(e).fontFamily"))
    hb = pg.locator("#pub-brand img").bounding_box()
    check(f"vitrine : logo affiché en grand ({hb['width']:.0f} × {hb['height']:.0f} px sur mobile)", hb["height"] > 130 and hb["width"] <= 390)
    pg.screenshot(path=OUT / "36-vitrine-logo.png")
    pg.goto(BASE + "/espace-interne"); pg.wait_for_selector(".auth > .wordmark.has-logo img")
    pg.wait_for_function("() => { const i = document.querySelector('.auth > .wordmark img'); return i && i.complete && i.naturalWidth > 0 }")
    hm = pg.locator(".auth > .wordmark img").bounding_box()
    check(f"connexion sur téléphone : logo en grand ({hm['width']:.0f} × {hm['height']:.0f} px)", hm["height"] > 130 and pg.locator(".auth > .wordmark small", has_text="Affiches").count() == 1)
    pg.screenshot(path=OUT / "37-connexion-logo-mobile.png")
    pc_login = new_page(1280, 800, False)
    pc_login.goto(BASE + "/espace-interne"); pc_login.wait_for_selector(".auth > .wordmark.has-logo img")
    pc_login.wait_for_function("() => { const i = document.querySelector('.auth > .wordmark img'); return i && i.complete && i.naturalWidth > 0 }")
    hp = pc_login.locator(".auth > .wordmark img").bounding_box()
    check(f"connexion sur ordinateur : logo en grand ({hp['width']:.0f} × {hp['height']:.0f} px)", hp["height"] >= 200)
    fs = float(pc_login.locator(".auth > .wordmark small").evaluate("e => parseFloat(getComputedStyle(e).fontSize)"))
    check(f"connexion sur ordinateur : « AFFICHES » à l’échelle du logo ({fs:.0f} px)", fs >= 20)
    pc_login.screenshot(path=OUT / "38-connexion-logo-pc.png")
    pc_login.context.close()
    pg.goto(BASE + "/"); pg.wait_for_selector("#pub-brand")
    ad.locator("#st-logo-size").fill("100")
    ad.locator(".toast", has_text="Taille du logo : 100 %").wait_for()
    check("affichette QR (PDF) téléchargée", (OUT / "affichette-qr.pdf").read_bytes()[:4] == b"%PDF")
    ad.wait_for_selector("text=Remise à zéro (période de test)")
    check("remise à zéro proposée au principal", ad.get_by_role("button", name="Effacer l’historique").count() == 1)
    saved_moves = list(DB["movements"])
    ad.get_by_role("button", name="Effacer l’historique").click()
    dlg = ad.get_by_role("dialog")
    dlg.get_by_label("Mot de passe du compte principal").fill("MauvaisMotDePasse")
    dlg.get_by_label("Tapez EFFACER pour confirmer").fill("effacer")
    dlg.get_by_role("button", name="Effacer l’historique").click()
    ad.locator(".toast", has_text="Mot de passe incorrect").wait_for()
    check("remise à zéro : mauvais mot de passe refusé, rien effacé", len(DB["movements"]) == len(saved_moves) and len(saved_moves) > 0)
    ad.screenshot(path=OUT / "16-remise-a-zero.png")
    dlg.get_by_label("Mot de passe du compte principal").fill("MonMotDePasse1")
    dlg.get_by_role("button", name="Effacer l’historique").click()
    ad.locator(".toast", has_text="terminé").wait_for()
    check("remise à zéro : historique effacé avec le mot de passe du principal", len(DB["movements"]) == 0 and ad.get_by_role("dialog").count() == 0)
    DB["movements"][:] = saved_moves
    DB["visuals"].append({"id": "vis-miss", "film_id": "film-1", "reference_code": "AF-0099", "label": "Image introuvable", "source": "tmdb", "tmdb_file_path": "/missing.jpg",
                          "tmdb_language": "fr", "image_path": None, "thumb_path": None, "status": "published", "created_at": "2026-01-01T00:00:00Z",
                          "stocks": [{"id": "s-miss", "visual_id": "vis-miss", "format_id": 1, "location_id": "loc-c2", "quantity": 2}], "prices": []})
    ad.goto(BASE + "/espace-interne/inventaire")
    ad.wait_for_selector("text=Générer le PDF")
    check("liste de stock : plus d’option « prix »", ad.locator("label.switch", has_text="Avec prix").count() == 0)
    ad.get_by_role("button", name="Générer le PDF").click()
    ad.wait_for_selector("text=PDF prêt", timeout=60000)
    with ad.expect_download() as dl:
        ad.locator("[data-dl]").click()
    pdf = Path(dl.value.path()).read_bytes()
    (OUT / "inventaire.pdf").write_bytes(pdf)
    check("Test 11 : PDF généré dans le navigateur, avec miniatures", pdf[:4] == b"%PDF" and len(pdf) > 30000)
    check("image indisponible signalée sans bloquer la génération", ad.get_by_text("1 miniature indisponible").count() >= 1)
    relayed = [c for c in CALLS if c[0] == "API" and c[1] == "/api/image"]
    check("miniatures TMDB sans CORS récupérées via le relais sécurisé", len(relayed) >= 6)
    ad.screenshot(path=OUT / "13-inventaire.png")
    import subprocess
    pdftext = lambda f: subprocess.run(["pdftotext", "-layout", str(f), "-"], capture_output=True, text=True).stdout
    t1 = pdftext(OUT / "inventaire.pdf")
    check("liste de stock (par emplacement par défaut) : case « Vu », aucun prix", "Stock par emplacement" in t1 and "VU" in t1 and "€" not in t1)
    ad.get_by_role("radio", name="Alphabétique").click()
    ad.get_by_role("button", name="Générer le PDF").click()
    ad.wait_for_selector("[data-ready]:not(.hidden)", timeout=60000)
    with ad.expect_download() as dl2:
        ad.locator("[data-dl]").click()
    (OUT / "inventaire-alphabetique.pdf").write_bytes(Path(dl2.value.path()).read_bytes())
    t2 = pdftext(OUT / "inventaire-alphabetique.pdf")
    check("liste de stock alphabétique, avec la colonne « Emplacement »", "Stock par ordre alphabétique" in t2 and "EMPLACEMENT" in t2 and "€" not in t2)

    print("\nCatalogue papier et classeur")
    ad.goto(BASE + "/espace-interne"); ad.get_by_role("heading", name="Tableau de bord").wait_for(); ad.wait_for_timeout(400)
    check("classeur jamais commencé : pas de rappel « à ajouter »", ad.get_by_text("à imprimer et ajouter").count() == 0)
    vis("vis-3a")["available_from"] = day_shift(5)
    free_of = lambda v: sum(x["quantity"] - reserved(x["id"]) for x in v["stocks"])
    # Une affiche dont tous les exemplaires sont réservés ne doit pas sortir sur le catalogue papier
    full = next(v for v in DB["visuals"] if v["status"] == "published" and v["id"] != "vis-3a" and free_of(v) > 0
                and not any(r["visual_id"] == v["id"] and r["status"] == "active" for r in DB["reservations"]))
    for i, x in enumerate(st for st in full["stocks"] if st["quantity"] - reserved(st["id"]) > 0):
        DB["reservations"].insert(0, {"id": f"res-cat-{i}", "number": 80 + i, "stock_id": x["id"], "visual_id": full["id"], "format_id": x["format_id"], "location_id": x["location_id"],
                                      "quantity": x["quantity"] - reserved(x["id"]), "customer_name": "Catalogue", "customer_phone": "0600000001", "note": None, "status": "active", "due_date": None,
                                      "notified_at": None, "reminded_at": None, "created_at": now_iso(), "created_by_name": "x", "closed_at": None, "closed_by_name": None, "purged_at": None})
    full_title = film(full["film_id"])["title"]
    ad.goto(BASE + "/espace-interne/catalogue-papier"); ad.wait_for_selector("text=Tout le catalogue")
    in_cat = [v for v in DB["visuals"] if v["status"] == "published" and free_of(v) > 0]
    ad.get_by_role("button", name="Imprimer tout le catalogue").click()
    cm = ad.get_by_role("dialog", name="Imprimer tout le catalogue")
    cm.get_by_role("button", name="Créer le PDF").click()
    cm.locator("[data-ready]:not(.hidden)").wait_for(timeout=90000)
    with ad.expect_download() as dl3:
        cm.locator("[data-dl]").click()
    (OUT / "catalogue.pdf").write_bytes(Path(dl3.value.path()).read_bytes())
    info = subprocess.run(["pdfinfo", str(OUT / "catalogue.pdf")], capture_output=True, text=True).stdout
    pages = int(re.search(r"Pages:\s+(\d+)", info).group(1))
    tc = pdftext(OUT / "catalogue.pdf")
    main_genres = sorted({(film(v["film_id"])["genres"] or ["Autres"])[0] for v in in_cat})
    check(f"catalogue papier : une page par affiche + une page par genre ({pages} pages)", pages == len(in_cat) + len(main_genres) and full not in in_cat)
    check("catalogue papier : classé par genre, bandeau du genre en haut des pages", all(g.upper() in tc for g in main_genres) and tc.index(main_genres[0].upper()) < tc.index(main_genres[-1].upper()))
    check(f"catalogue papier : affiche entièrement réservée absente ({full_title}, {full['reference_code']})", full["reference_code"] not in tc and any(v["reference_code"] in tc for v in in_cat))
    check("catalogue papier : formats avec prix, référence à indiquer en caisse", "€" in tc and "RÉFÉRENCE À INDIQUER EN CAISSE" in tc and "AF-" in tc)
    check("catalogue papier : affiche à venir signalée", "BIENTÔT" in tc)
    cm.get_by_role("button", name=re.compile("Marquer les .* pages comme ajoutées au classeur")).click()
    ad.locator(".toast", has_text="marquées dans le classeur").wait_for()
    check("toutes les pages imprimées marquées dans le classeur", all(v.get("binder_added_at") for v in in_cat))
    # Une affiche n'est plus en stock → rappel sur l'accueil ; une autre revient en stock → page à ajouter
    # (ici : tous ses exemplaires restants viennent d'être réservés)
    gone = next(v for v in in_cat if v["id"] != "vis-3a")
    for i, x in enumerate(st for st in gone["stocks"] if st["quantity"] - reserved(st["id"]) > 0):
        DB["reservations"].insert(0, {"id": f"res-gone-{i}", "number": 90 + i, "stock_id": x["id"], "visual_id": gone["id"], "format_id": x["format_id"], "location_id": x["location_id"],
                                      "quantity": x["quantity"] - reserved(x["id"]), "customer_name": "Classeur", "customer_phone": "0600000002", "note": None, "status": "active", "due_date": None,
                                      "notified_at": None, "reminded_at": None, "created_at": now_iso(), "created_by_name": "x", "closed_at": None, "closed_by_name": None, "purged_at": None})
    back = next(v for v in DB["visuals"] if v["status"] == "published" and not v.get("binder_added_at") and v is not full)
    if back["stocks"]: back["stocks"][0]["quantity"] = 2
    else: back["stocks"].append({"id": "s-back", "visual_id": back["id"], "format_id": 1, "location_id": "loc-a", "quantity": 2})
    ad.goto(BASE + "/espace-interne"); ad.get_by_role("heading", name="Tableau de bord").wait_for()
    ad.wait_for_selector("text=1 page à retirer du classeur")
    check("accueil : rappel « page à retirer du classeur » quand toutes ses affiches sont réservées", ad.locator("[data-binder-out='%s']" % gone["id"]).count() == 1)
    check("accueil : rappel « page à ajouter » quand une affiche revient en stock", ad.get_by_text("1 page à imprimer et ajouter").count() == 1)
    ad.wait_for_timeout(400); ad.screenshot(path=OUT / "27-accueil-classeur.png", full_page=True)
    ad.locator("[data-binder-out='%s']" % gone["id"]).click()
    ad.locator(".toast", has_text="Page retirée du classeur").wait_for()
    check("validation « Retirée » : rappel disparu", gone.get("binder_added_at") is None and ad.get_by_text("à retirer du classeur").count() == 0)
    ad.goto(BASE + "/espace-interne/affiche/" + back["id"]); ad.wait_for_selector("text=Page pas encore dans le classeur")
    ad.get_by_role("button", name="Page du catalogue").click()
    cm = ad.get_by_role("dialog", name="Page du catalogue papier")
    cm.get_by_role("button", name="Créer le PDF").click()
    cm.locator("[data-ready]:not(.hidden)").wait_for(timeout=60000)
    with ad.expect_download() as dl4:
        cm.locator("[data-dl]").click()
    (OUT / "catalogue-une-page.pdf").write_bytes(Path(dl4.value.path()).read_bytes())
    p1 = int(re.search(r"Pages:\s+(\d+)", subprocess.run(["pdfinfo", str(OUT / "catalogue-une-page.pdf")], capture_output=True, text=True).stdout).group(1))
    cm.get_by_role("button", name="Marquer comme ajoutée au classeur").click()
    ad.locator(".toast", has_text="Page marquée dans le classeur").wait_for()
    check("page d’une seule affiche : 1 page, puis marquée dans le classeur", p1 == 1 and bool(back.get("binder_added_at")))
    # Impression d'une partie : un seul genre
    ad.goto(BASE + "/espace-interne/catalogue-papier"); ad.wait_for_selector("text=Par genre")
    pub_cat = [v for v in DB["visuals"] if v["status"] == "published" and free_of(v) > 0]
    g_one = (film(pub_cat[0]["film_id"])["genres"] or ["Autres"])[0]
    n_one = sum(1 for v in pub_cat if (film(v["film_id"])["genres"] or ["Autres"])[0] == g_one)
    ad.locator(f"[data-sec='{g_one}']").click()
    check(f"catalogue par genre : « {g_one} » seul → {n_one} page(s)", f"Imprimer {n_one} page" in ad.locator("[data-sec-print]").inner_text())
    ad.locator("[data-sec-print]").click()
    cm = ad.get_by_role("dialog", name=f"Catalogue · {g_one}")
    cm.get_by_role("button", name="Créer le PDF").click()
    cm.locator("[data-ready]:not(.hidden)").wait_for(timeout=60000)
    with ad.expect_download() as dl5:
        cm.locator("[data-dl]").click()
    (OUT / "catalogue-genre.pdf").write_bytes(Path(dl5.value.path()).read_bytes())
    pg5 = int(re.search(r"Pages:\s+(\d+)", subprocess.run(["pdfinfo", str(OUT / "catalogue-genre.pdf")], capture_output=True, text=True).stdout).group(1))
    check("catalogue d’un seul genre : ses pages uniquement, sans page de séparation, genre en bandeau", pg5 == n_one and g_one.upper().replace(" ", "") in pdftext(OUT / "catalogue-genre.pdf").replace(" ", ""))
    cm.get_by_role("button", name="Fermer").click()
    # Genre corrigé à la main sur la fiche d'une affiche, puis filtre du stock
    am = film(vis("vis-3a")["film_id"]); before = list(am["genres"])
    ad.goto(BASE + "/espace-interne/affiche/vis-3a"); ad.wait_for_selector("text=Genre")
    ad.locator("[data-act='genres']").click()
    gd = ad.get_by_role("dialog", name=re.compile("^Genres"))
    gd.locator("[data-g-main]").select_option("Romance")
    gd.locator("[data-g-other='Comédie']").click()
    gd.get_by_role("button", name="Enregistrer").click()
    ad.locator(".toast", has_text="Genre : Romance, Comédie").wait_for()
    check("fiche : genres modifiés (principal + secondaire)", am["genres"] == ["Romance", "Comédie"] and ad.locator("[data-genres]").inner_text().startswith("Romance"))
    ad.goto(BASE + "/espace-interne/stock?genre=Romance"); ad.wait_for_selector("[data-count]"); ad.wait_for_timeout(300)
    check("stock : filtre par genre", ad.locator("[data-count]").inner_text() == "1 résultat" and ad.locator("select[data-f='decennie'] option").count() >= 3)
    am["genres"] = before
    vis("vis-3a")["available_from"] = day_shift(-1)
    DB["reservations"][:] = [r for r in DB["reservations"] if not r["id"].startswith(("res-cat-", "res-gone-"))]

    print("\nInvitation du Lido, activation, transfert (Test 2)")
    ad.goto(BASE + "/espace-interne/administrateurs")
    ad.wait_for_selector("text=Inviter un compte")
    ad.get_by_label("Adresse e-mail à inviter").fill("contact@lido.example")
    ad.get_by_role("button", name="Envoyer l’invitation").click()
    ad.wait_for_selector("text=Invitation en attente")
    check("invitation : statut « Invitation en attente »", prof(LIDO)["status"] == "invited")
    check("pas de transfert possible avant activation", ad.locator("[data-id='%s'] [data-act=transfer]" % LIDO).count() == 0)
    ad.screenshot(path=OUT / "14-administrateurs.png", full_page=True)
    lido = new_page(390, 844, True)
    lido.goto(f"{BASE}/espace-interne/activation#access_token={jwt(LIDO)}&expires_at={int(time.time()) + 3600}&expires_in=3600&refresh_token=r-lido&token_type=bearer&type=invite")
    lido.wait_for_selector("text=Activer mon compte", timeout=15000)
    lido.screenshot(path=OUT / "15-activation.png")
    lido.get_by_label("Votre nom").fill("Cinéma Le Lido")
    lido.get_by_label("Mot de passe", exact=True).fill("LidoMotDePasse2")
    lido.get_by_label("Confirmer le mot de passe").fill("LidoMotDePasse2")
    lido.get_by_role("button", name="Activer mon compte").click()
    lido.wait_for_selector("text=Sécurisez votre compte")
    check("activation : aucun « accès refusé », la double authentification est demandée aussitôt", lido.locator(".alert.error").count() == 0
          and lido.get_by_text("Accès réservé").count() == 0 and prof(LIDO)["display_name"] == "Cinéma Le Lido")
    lido.screenshot(path=OUT / "15b-activation-double-auth.png")
    lido.locator("#mfa-new").fill(MFA_CODE)
    lido.get_by_role("button", name="Activer la double authentification").click()
    lido.get_by_role("heading", name="Tableau de bord").wait_for()
    check("nouveau compte : double authentification activée avant d’accéder", any(f["status"] == "verified" for f in FACTORS.get(LIDO, [])))
    check("Test 2 : le compte du Lido est activé et accède au tableau de bord", prof(LIDO)["status"] == "active" and USERS[LIDO]["password"] == "LidoMotDePasse2")
    check("administrateur ordinaire : pas de gestion des comptes dans le menu", lido.locator("a[href='/espace-interne/administrateurs']").count() == 0)
    lido.goto(BASE + "/espace-interne/reglages"); lido.wait_for_selector("text=Mon compte"); lido.wait_for_timeout(600)
    check("administrateur ordinaire : aucune remise à zéro proposée", lido.get_by_text("Remise à zéro").count() == 0)

    print("\nCaisse : montants réservés au principal, sorties sans vente à vérifier")
    check("administrateur ordinaire : pas de « Caisse » dans le menu", lido.locator("a[href='/espace-interne/caisse']").count() == 0)
    lido.goto(BASE + "/espace-interne/caisse"); lido.wait_for_selector("text=Réservé aux administrateurs")
    check("administrateur ordinaire : page Caisse refusée", lido.get_by_text("Total encaissé").count() == 0)
    lido.goto(BASE + "/espace-interne/historique"); lido.wait_for_selector(".moves li")
    check("administrateur ordinaire : aucun montant dans l’historique", lido.locator(".sale-line").count() == 0 and "€" not in lido.locator("[data-list]").inner_text())
    tv, tst = next((v, st) for v in DB["visuals"] if v["status"] == "published" for st in v["stocks"] if st["quantity"] - reserved(st["id"]) > 0)
    fl = next(f["label"] for f in DB["formats"] if f["id"] == tst["format_id"]); ln = next(l["name"] for l in DB["locations"] if l["id"] == tst["location_id"])
    lido.goto(BASE + "/espace-interne/affiche/" + tv["id"]); lido.wait_for_selector("h2:has-text('Historique')")
    lido.get_by_label(f"Retirer un exemplaire ({fl}, {ln})").first.click()
    rm = lido.get_by_role("dialog", name="Retirer du stock")
    n_moves = len(DB["movements"])
    rm.get_by_role("button", name="Affiche abîmée").click()
    lido.locator(".toast", has_text="Indiquez le motif").wait_for()
    check("sortie sans vente : motif obligatoire (rien enregistré sans)", len(DB["movements"]) == n_moves)
    rm.locator("#rm-note").fill("Déchirée en rangeant")
    rm.get_by_role("button", name="Affiche abîmée").click()
    lido.locator(".toast", has_text="Affiche abîmée").wait_for()
    exit_mv = DB["movements"][0]
    check("sortie sans vente par un administrateur : enregistrée, à vérifier", exit_mv["reason"] == "damaged" and exit_mv["note"] == "Déchirée en rangeant" and not exit_mv.get("reviewed_at"))
    ad.goto(BASE + "/espace-interne"); ad.get_by_role("heading", name="Tableau de bord").wait_for()
    ad.wait_for_selector("text=1 sortie sans vente à vérifier")
    ad.wait_for_selector("text=Encaissé aujourd’hui")
    check("principal : alerte « sortie sans vente à vérifier » et encaissé du jour sur l’accueil", ad.locator(".cash-today").count() == 1)
    ad.screenshot(path=OUT / "28-accueil-caisse.png", full_page=True)
    with ad.expect_download() as dl_csv:
        ad.goto(BASE + "/espace-interne/caisse"); ad.wait_for_selector("text=Total encaissé")
        total = sum(x["total_cents"] for x in DB["sales"]); cash = sum(x["total_cents"] for x in DB["sales"] if x["payment"] == "cash")
        eur = lambda c: f"{c / 100:.2f}".replace(".", ",")
        txt = ad.locator("[data-sum]").inner_text()
        check(f"caisse : total du jour ({eur(total)} €) et espèces ({eur(cash)} €)", eur(total) in txt and eur(cash) in txt)
        check("caisse : vente à prix modifié signalée avec son motif", ad.locator(".sale-row.changed", has_text="Prix employé").count() >= 1)
        check("caisse : détail par vendeur", ad.get_by_text("Par vendeur").count() == 1)
        check("caisse : sortie à vérifier listée avec son motif", ad.locator("[data-review-box]", has_text="Déchirée en rangeant").count() == 1)
        ad.screenshot(path=OUT / "29-caisse.png", full_page=True)
        ad.get_by_role("button", name="Exporter (Excel)").click()
    csv_text = Path(dl_csv.value.path()).read_text(encoding="utf-8-sig")
    check("caisse : export Excel (CSV) avec prix prévu, encaissé, paiement et motif", "Prix encaissé" in csv_text and "Prix employé" in csv_text and "Carte" in csv_text)
    ad.get_by_role("radio", name="Dates…").click()
    check("caisse : choix de dates personnalisées affiché", ad.locator("#cd-from").is_visible() and ad.locator("#cd-to").is_visible())
    today_paris = datetime.datetime.now(ZoneInfo("Europe/Paris")).date()
    ad.locator("#cd-from").fill((today_paris - datetime.timedelta(days=10)).isoformat())
    ad.locator("#cd-to").fill((today_paris - datetime.timedelta(days=2)).isoformat())
    ad.wait_for_selector("text=Aucune vente enregistrée sur cette période")
    check("caisse : période sans vente → 0 €", "0,00" in ad.locator("[data-sum]").inner_text() and "periode=custom" in ad.url and "du=" in ad.url)
    ad.locator("#cd-to").fill(today_paris.isoformat())
    ad.wait_for_selector("text=Total encaissé")
    ad.wait_for_function("() => !document.body.innerText.includes('Aucune vente enregistrée')")
    check("caisse : période personnalisée incluant aujourd’hui → ventes du jour comptées", eur(total) in ad.locator("[data-sum]").inner_text() and ad.locator("[data-sum] .eyebrow").inner_text().lower().startswith("du "))
    ad.screenshot(path=OUT / "29b-caisse-dates.png")
    ad.reload(); ad.wait_for_selector("text=Total encaissé")
    check("caisse : dates conservées dans l’adresse (rechargement)", ad.locator("#cd-to").input_value() == today_paris.isoformat() and ad.locator("#cd-from").is_visible())
    ad.locator("[data-review-box]").get_by_role("button", name="Vérifié").click()
    ad.locator(".toast", has_text="vérifiée").wait_for()
    check("principal : sortie marquée « vérifiée »", bool(exit_mv.get("reviewed_at")) and ad.locator("[data-review-box] .review-card").count() == 0)
    ad.goto(BASE + "/espace-interne/historique"); ad.wait_for_selector(".moves li")
    check("principal : montants visibles dans l’historique (prix modifié mis en évidence)", ad.locator(".sale-line").count() >= 1 and ad.locator(".sale-line.changed").count() >= 1)
    ad.screenshot(path=OUT / "30-historique-montants.png", full_page=True)

    print("\nAppli sur l’écran d’accueil et notifications")
    check("notification au principal demandée après chaque vente", sum(1 for c in NOTIFY_CALLS if c.get("type") == "sales") >= 3)
    man = pg.request.get(BASE + "/manifest.webmanifest")
    mj = man.json() if man.ok else {}
    check("manifest de l’appli servi (espace interne, icônes)", man.ok and mj.get("start_url") == "/espace-interne" and mj.get("display") == "standalone" and len(mj.get("icons", [])) == 3)
    swr = pg.request.get(BASE + "/sw.js")
    ico = pg.request.get(BASE + "/icons/lido-icon-192.png")
    check("icônes de l’appli (manifest + iPhone) toutes présentes", all(pg.request.get(BASE + i["src"]).ok for i in mj.get("icons", [])) and pg.request.get(BASE + "/icons/lido-apple-touch-icon.png").ok)
    check("service worker et icônes servis", swr.ok and "showNotification" in swr.text() and ico.ok and ico.headers.get("content-type") == "image/png")
    check("vitrine publique : pas d’installation proposée", pg.locator('link[rel="manifest"]').count() == 0)
    auth_owner = ad.evaluate("() => localStorage.getItem('ca-auth')")

    def device_page(ua, w, h, mobile, init=None, perms=None):
        ctx = browser.new_context(viewport={"width": w, "height": h}, device_scale_factor=2, is_mobile=mobile, has_touch=mobile, locale="fr-FR", user_agent=ua)
        ctx.route(f"{SUPA}/**", handle_supabase)
        ctx.route_web_socket(re.compile(r"wss://test-projet\.supabase\.co/realtime/v1/websocket.*"), handle_ws)
        ctx.route(re.compile(r".*/api/(tmdb|admins|setup|image|maintenance|account|notify|config|films-sync)(\?.*)?$"), handle_api)
        ctx.route("https://cdn.jsdelivr.net/**", handle_cdn)
        ctx.add_init_script("localStorage.setItem('ca-auth', %s)" % json.dumps(auth_owner))
        if init: ctx.add_init_script(init)
        if perms: ctx.grant_permissions(perms, origin=BASE)
        p = ctx.new_page()
        p.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        p.goto(BASE + "/espace-interne/reglages"); p.wait_for_selector("[data-notif]")
        return p

    IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
    ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    ip = device_page(IPHONE, 390, 844, True)
    check("iPhone (Safari, pas installée) : tutoriel « Sur l’écran d’accueil »", ip.locator("[data-notif]", has_text="Sur l’écran d’accueil").count() == 1
          and ip.get_by_role("button", name=re.compile("Activer les notifications")).count() == 0)
    check("espace interne : manifest et icône iPhone ajoutés", ip.locator('link[rel="manifest"]').count() == 1 and ip.locator('link[rel="apple-touch-icon"]').count() == 1)
    ip.locator("[data-notif]").scroll_into_view_if_needed(); ip.screenshot(path=OUT / "31-notifications-iphone.png")
    ip.context.close()
    PERM = lambda state: "Object.defineProperty(Notification, 'permission', { get: () => '%s' }); Notification.requestPermission = async () => 'granted'" % state
    an = device_page(ANDROID, 412, 900, True, PERM("default"))
    check("Android (navigateur) : installation expliquée + activation possible", an.locator("[data-notif]", has_text="Installer l’application").count() == 1
          and an.get_by_role("button", name="Activer les notifications sur cet appareil").count() == 1)
    an.screenshot(path=OUT / "32-notifications-android.png")
    an.context.close()

    FAKE_PUSH = PERM("granted") + """;(() => {
      let on = false
      const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/appareil-test', options: { applicationServerKey: null },
        toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } } },
        async unsubscribe() { on = false; return true } }
      PushManager.prototype.subscribe = async function (o) { on = true; sub.options.applicationServerKey = new Uint8Array(o.applicationServerKey).buffer; return sub }
      PushManager.prototype.getSubscription = async function () { return on ? sub : null }
    })()"""
    pc = device_page("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", 1280, 900, False, FAKE_PUSH)
    check("ordinateur : bouton d’activation direct, sans tutoriel", pc.get_by_role("button", name="Activer les notifications sur cet appareil").count() == 1 and pc.locator(".tuto").count() == 0)
    check("principal : notification de chaque vente proposée", pc.locator("[data-notif]", has_text="Chaque vente").count() == 1)
    n_test = sum(1 for c in NOTIFY_CALLS if c.get("type") == "test")
    pc.get_by_role("button", name="Activer les notifications sur cet appareil").click()
    pc.wait_for_selector("text=Activées sur cet appareil")
    dev = PUSH.get("https://fcm.googleapis.com/fcm/send/appareil-test")
    check("activation : appareil enregistré pour ce compte (Windows · Chrome)", bool(dev) and dev["user_id"] == OWNER and "Windows" in (dev["device"] or "") and dev["notify_sales"] and dev["notify_reservations"])
    pc.wait_for_timeout(300)
    check("activation : notification d’essai envoyée", sum(1 for c in NOTIFY_CALLS if c.get("type") == "test") == n_test + 1)
    pc.screenshot(path=OUT / "33-notifications-activees.png")
    pc.locator("[data-notif] label", has_text="Chaque vente").click()
    pc.locator(".toast", has_text="Préférence enregistrée").wait_for()
    check("principal : heure du rappel des réservations, 9 h par défaut", pc.locator("#nt-hour").input_value() == "540" and pc.locator("[data-notif]", has_text="Chaque jour vers 9 h").count() >= 1)
    check("principal : créneaux de 30 minutes de 6 h à 22 h", pc.locator("#nt-hour option").count() == 33 and pc.locator("#nt-hour option", has_text="18 h 30").count() == 1)
    pc.locator("#nt-hour").select_option("1110")
    pc.locator(".toast", has_text="chaque jour à 18 h 30").wait_for()
    check("principal : heure changée (18 h 30) et affichée", DB["app_settings"]["reservation_notify_hour"] == 18 and DB["app_settings"]["reservation_notify_minute"] == 30
          and pc.locator("[data-notif]", has_text="vers 18 h 30").count() >= 1)
    n_rt = sum(1 for c in NOTIFY_CALLS if c.get("type") == "reservations-test")
    pc.get_by_role("button", name="Voir le rappel du jour sur cet appareil").click()
    pc.locator(".toast", has_text="Envoyé").or_(pc.locator(".toast", has_text="Rappel envoyé")).first.wait_for()
    check("principal : aperçu du rappel du jour sur son appareil", sum(1 for c in NOTIFY_CALLS if c.get("type") == "reservations-test") == n_rt + 1)
    pc.screenshot(path=OUT / "33b-notifications-heure.png", full_page=True)
    check("préférence : ventes coupées, réservations gardées", dev and PUSH[dev["endpoint"]]["notify_sales"] is False and PUSH[dev["endpoint"]]["notify_reservations"] is True)
    pc.get_by_role("button", name="Désactiver sur cet appareil").click()
    pc.wait_for_selector("text=Activer les notifications sur cet appareil")
    check("désactivation : appareil retiré", "https://fcm.googleapis.com/fcm/send/appareil-test" not in PUSH)
    pc.context.close()
    lido.goto(BASE + "/espace-interne/reglages"); lido.wait_for_selector("[data-notif]")
    check("administrateur : notifications « clients à prévenir » seulement (pas les ventes)", lido.locator("[data-notif]", has_text="Clients à prévenir").count() == 1 and lido.locator("[data-notif]", has_text="Chaque vente").count() == 0)
    check("administrateur : voit l’heure du rappel mais ne peut pas la changer", lido.locator("#nt-hour").count() == 0 and lido.locator("[data-notif]", has_text="vers 18 h 30").count() == 1)
    ad.goto(BASE + "/espace-interne/administrateurs"); ad.wait_for_selector("text=Inviter un compte")
    lido.goto(BASE + "/espace-interne"); lido.get_by_role("heading", name="Tableau de bord").wait_for()

    print("\nStatistiques (principal uniquement)")
    n_views = sum(DB["views"].values())
    check(f"vitrine : fiches ouvertes comptées anonymement ({n_views})", n_views >= 1)
    ad.goto(BASE + "/espace-interne/statistiques?periode=all"); ad.wait_for_selector("text=À retenir")
    total_q = sum(x["quantity"] for x in DB["sales"])
    first_kpi = ad.locator("[data-stats] .cash-stats .stat b").first.inner_text().replace("\u202f", "").replace(" ", "")
    check(f"statistiques : affiches vendues depuis le début ({total_q})", first_kpi == str(total_q))
    mvs = {m["id"]: m for m in DB["movements"]}
    per_film = {}
    for x in DB["sales"]: t = mvs[x["movement_id"]]["film_title"]; per_film[t] = per_film.get(t, 0) + x["quantity"]
    best = sorted(per_film.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    films_card = ad.locator(".stat-card", has=ad.get_by_role("heading", name="Films les plus vendus"))
    check(f"statistiques : film le plus vendu en tête ({best})", best in films_card.locator(".bars li").first.inner_text())
    check("statistiques : phrases « À retenir » (film le plus vendu…)", ad.locator(".insights li", has_text="est le film le plus vendu").count() == 1)
    genres_card = ad.locator(".stat-card", has=ad.get_by_role("heading", name="Genres"))
    check("statistiques : ventes par genre (genre principal TMDB)", genres_card.locator(".bars li").count() >= 1 and any(g in genres_card.inner_text() for g in ("Science-Fiction", "Animation", "Comédie", "Musical")))
    check("statistiques : carte jours × heures", ad.locator(".heat .hc").count() >= 7 * 14)
    check("statistiques : évolution (graphique) et moment par rapport à la sortie du film", ad.locator(".colchart .col").count() >= 1
          and ad.locator(".stat-card", has_text="Quand par rapport à la sortie du film").locator(".bars li").count() >= 1)
    vit_card = ad.locator(".stat-card", has=ad.get_by_role("heading", name="Vitrine en ligne"))
    check("statistiques : vues de la vitrine", str(n_views) in vit_card.locator(".mini-kpis").inner_text())
    check("statistiques : aucune statistique par vendeur", ad.get_by_text("Par vendeur").count() == 0 and ad.get_by_text("vendeur").count() == 0)
    ad.screenshot(path=OUT / "39-statistiques.png", full_page=True)
    ad.get_by_role("button", name="Compléter depuis TMDB").click()
    ad.locator(".toast", has_text="Infos des films complétées").wait_for(timeout=15000)
    check("statistiques : dates de sortie en France complétées depuis TMDB (par lots)", all(f.get("tmdb_synced_at") for f in DB["films"] if f.get("tmdb_id")) and len(SYNC_CALLS) >= 2
          and ad.get_by_role("button", name="Compléter depuis TMDB").count() == 0)
    ad.get_by_role("radio", name="Ce mois").click()
    ad.wait_for_function("() => /Ce mois-ci/.test(document.querySelector('[data-stats] .eyebrow')?.textContent || '')")
    check("statistiques : période « Ce mois » (adresse mise à jour)", "periode=month" in ad.url)
    with ad.expect_download() as dl_st:
        ad.get_by_role("button", name="Bilan PDF").click()
    st_pdf = OUT / "bilan-statistiques.pdf"; st_pdf.write_bytes(Path(dl_st.value.path()).read_bytes())
    st_txt = subprocess.run(["pdftotext", "-layout", str(st_pdf), "-"], capture_output=True, text=True).stdout
    check("bilan PDF : chiffres clés, à retenir, films, genres, stock", all(t in st_txt for t in ("Bilan", "À retenir", "Films les plus vendus", "Genres", "Stock")) and best in st_txt)
    ad.goto(BASE + "/espace-interne/administrateurs"); ad.wait_for_selector("text=Inviter un compte")

    print("\nTrois rôles : Employé, Administrateur, Principal")
    check("comptes : aide des trois rôles", ad.get_by_text("Les trois rôles").count() == 1 and ad.locator(".roles-help", has_text="Ne gère pas").count() == 1)
    check("invitation : rôle Employé par défaut", INVITES and INVITES[0].get("role") == "admin")
    ad.reload(); ad.wait_for_selector("[data-id='%s'] [data-role]" % LIDO)
    check("comptes : rôle affiché « Employé », choix Employé / Administrateur / Principal", ad.locator("[data-id='%s'] .badge" % LIDO, has_text="Employé").count() == 1
          and ad.locator("[data-id='%s'] [data-role] option" % LIDO).count() == 3)
    ad.locator("[data-id='%s'] [data-role]" % LIDO).select_option("manager")
    ad.locator(".toast", has_text="Administrateur").wait_for()
    check("principal : passe le compte en Administrateur", prof(LIDO)["role"] == "manager")
    ad.screenshot(path=OUT / "14b-comptes-roles.png", full_page=True)
    lido.goto(BASE + "/espace-interne/caisse"); lido.wait_for_selector("text=Total encaissé")
    check("Administrateur : accès à la caisse et aux montants", lido.locator("[data-sum]", has_text="Espèces").count() == 1)
    lido.goto(BASE + "/espace-interne/administrateurs"); lido.wait_for_selector("text=Réservé au principal")
    check("Administrateur : pas de gestion des comptes", lido.get_by_text("Inviter un compte").count() == 0)
    lido.goto(BASE + "/espace-interne/statistiques"); lido.wait_for_selector("text=Réservé au principal")
    check("Administrateur : statistiques réservées au principal", lido.get_by_text("À retenir").count() == 0)
    lido.goto(BASE + "/espace-interne/reglages"); lido.wait_for_selector("[data-notif]")
    check("Administrateur : réglages de la vitrine et heure du rappel modifiables", lido.locator("#st-cat").is_enabled() and lido.locator("#nt-hour").count() == 1)
    check("Administrateur : ni comptes, ni double authentification obligatoire, ni remise à zéro", lido.locator("a[href='/espace-interne/administrateurs']").count() == 0
          and lido.locator("input[name=require_mfa]").count() == 0 and lido.get_by_text("Remise à zéro").count() == 0)
    ad.locator("[data-id='%s'] [data-role]" % LIDO).select_option("admin")
    ad.locator(".toast", has_text="Employé").wait_for()
    check("principal : repasse le compte en Employé", prof(LIDO)["role"] == "admin")
    lido.goto(BASE + "/espace-interne/caisse"); lido.wait_for_selector("text=Réservé aux administrateurs")
    check("Employé : caisse de nouveau refusée", lido.get_by_text("Total encaissé").count() == 0)
    lido.goto(BASE + "/espace-interne"); lido.get_by_role("heading", name="Tableau de bord").wait_for()
    ad.reload()
    ad.wait_for_selector("text=Transférer le rôle principal")
    ad.locator("[data-id='%s'] [data-act=reset-mfa]" % LIDO).click()
    ad.get_by_role("dialog", name="Réinitialiser la double authentification ?").get_by_role("button", name="Réinitialiser").click()
    ad.locator(".toast", has_text="Double authentification réinitialisée").wait_for()
    check("principal : réinitialisation de la double authentification d’un compte (téléphone perdu)", FACTORS.get(LIDO) == [])
    before = (len(DB["visuals"]), len(DB["movements"]), json.dumps([v["stocks"] for v in DB["visuals"]]))
    ad.locator("[data-id='%s'] [data-act=transfer]" % LIDO).click()
    ad.wait_for_selector("text=Aucune donnée n’est modifiée")
    ad.get_by_role("button", name="Transférer", exact=True).click()
    ad.wait_for_selector("text=Cinéma Le Lido est maintenant Principal")
    check("Test 2 : transfert du rôle principal (atomique, données intactes ; l’ancien principal devient Administrateur)", prof(LIDO)["role"] == "owner" and prof(OWNER)["role"] == "manager" and before == (len(DB["visuals"]), len(DB["movements"]), json.dumps([v["stocks"] for v in DB["visuals"]])))
    ad.wait_for_timeout(600)
    check("ancien principal : redirigé, plus d’accès à la gestion des comptes", "/reglages" in ad.url and ad.locator("a[href='/espace-interne/administrateurs']").count() == 0)
    lido.goto(BASE + "/espace-interne/administrateurs")
    lido.wait_for_selector("text=Inviter un compte")
    lido.locator("[data-id='%s'] [data-act=disable]" % OWNER).click()
    lido.get_by_role("dialog", name="Désactiver ce compte ?").get_by_role("button", name="Désactiver").click()
    lido.locator(".toast", has_text="Compte désactivé").wait_for()
    check("Test 2 : ancien compte désactivé par le Lido, données conservées", prof(OWNER)["status"] == "disabled" and len(DB["movements"]) > 5)
    ad.goto(BASE + "/espace-interne")
    ad.wait_for_selector("text=Compte désactivé")
    check("compte désactivé : accès révoqué à l’ouverture", ad.get_by_text("Contactez le principal").count() == 1)

    print("\nMot de passe oublié (Test 3)")
    lido.goto(BASE + "/espace-interne/mot-de-passe-oublie")
    lido.get_by_label("Adresse e-mail").fill("contact@lido.example")
    lido.get_by_role("button", name="Envoyer le lien").click()
    lido.wait_for_selector("text=un e-mail avec un lien")
    rec = [c for c in CALLS if c[1] == "/auth/v1/recover"][-1]
    check("Test 3 : demande de lien envoyée pour la bonne adresse", rec[2].get("email") == "contact@lido.example")
    lido.goto(f"{BASE}/espace-interne/nouveau-mot-de-passe#access_token={jwt(LIDO)}&expires_at={int(time.time()) + 3600}&expires_in=3600&refresh_token=r-lido&token_type=bearer&type=recovery")
    lido.wait_for_selector("text=Nouveau mot de passe", timeout=15000)
    lido.get_by_label("Nouveau mot de passe").fill("Nouveau-Mdp-2026")
    lido.get_by_label("Confirmer le mot de passe").fill("Nouveau-Mdp-2026")
    lido.get_by_role("button", name="Enregistrer le mot de passe").click()
    lido.wait_for_selector("text=Mot de passe modifié. Connectez-vous")
    check("Test 3 : nouveau mot de passe enregistré, retour à la connexion", USERS[LIDO]["password"] == "Nouveau-Mdp-2026" and "/espace-interne" in lido.url)
    lido.get_by_label("Adresse e-mail").fill("contact@lido.example")
    lido.get_by_label("Mot de passe", exact=True).fill("Nouveau-Mdp-2026")
    lido.get_by_role("button", name="Se connecter").click()
    lido.wait_for_selector("text=Sécurisez votre compte")
    check("après réinitialisation : activation d’un nouveau téléphone demandée", True)
    lido.locator("#mfa-new").fill(MFA_CODE)
    lido.get_by_role("button", name="Activer la double authentification").click()
    lido.get_by_role("heading", name="Tableau de bord").wait_for()
    check("Test 3 : reconnexion avec le nouveau mot de passe", True)
    lido.goto(BASE + "/espace-interne/stock")
    lido.reload()
    lido.get_by_role("heading", name="Stock des affiches").wait_for()
    check("actualisation d’une page privée : session conservée", lido.get_by_role("heading", name="Stock des affiches").count() == 1)

    print("\nSession ancienne sur un autre appareil")
    old = new_page(390, 844, True)
    old.goto(BASE + "/")
    old.evaluate("""([k, v]) => localStorage.setItem(k, v)""", ["ca-auth", json.dumps(dict(session(LIDO), access_token=jwt(LIDO, "aal1", "sid-perimee")))])
    REVOKED.add("sid-perimee")
    old.goto(BASE + "/espace-interne")
    old.wait_for_selector("text=Votre session a expiré")
    check("session coupée par le serveur : retour à la connexion avec un message clair", old.get_by_role("button", name="Se connecter").count() == 1 and old.get_by_text("Bearer").count() == 0)
    check("session coupée : aucune donnée demandée sans session valide", not any(c[1] == "/rest/v1/poster_visuals" and c[3] is None for c in CALLS))

    print("\nVitrine : affiche à venir entièrement réservée")
    vf = vis("vis-5a"); vf["available_from"] = day_shift(9)
    st5 = next(x for x in vf["stocks"] if x["quantity"] > 0)
    DB["reservations"].insert(0, {"id": "res-full", "number": 99, "stock_id": st5["id"], "visual_id": "vis-5a", "format_id": st5["format_id"], "location_id": st5["location_id"],
                                  "quantity": st5["quantity"], "customer_name": "Test", "customer_phone": "0600000000", "note": None, "status": "active", "due_date": None,
                                  "notified_at": None, "reminded_at": None, "created_at": now_iso(), "created_by_name": "x", "closed_at": None, "closed_by_name": None, "purged_at": None})
    pg.goto(BASE + "/"); pg.wait_for_selector("text=Toutes les affiches"); pg.wait_for_timeout(500)
    fc = pg.locator("a.pcard[href^='/affiche/vis-5a']").first
    check("vitrine : bandeau « Tout est réservé » sur l’affiche", fc.locator(".sold-band").count() == 1 and "TOUTES RÉSERVÉES" in fc.inner_text().upper())
    fc.scroll_into_view_if_needed(); pg.wait_for_timeout(300); pg.screenshot(path=OUT / "03d-vitrine-tout-reserve.png")
    lido.goto(BASE + "/espace-interne/affiche/vis-5a"); lido.wait_for_selector("text=Réservations clients")
    check("espace interne : badge « Tout est réservé »", lido.locator(".badge.full", has_text="Tout est réservé").count() >= 1)

    print("\nOrdinateur (captures)")
    d = new_page(1440, 900, False)
    d.goto(BASE + "/")
    d.wait_for_selector("text=Toutes les affiches"); d.wait_for_timeout(900)
    d.screenshot(path=OUT / "20-vitrine-ordinateur.png")
    d.locator("a.pcard[href^='/affiche/vis-2a']").first.click(); d.wait_for_timeout(800)
    d.screenshot(path=OUT / "21-fiche-ordinateur.png")
    d.goto(BASE + "/espace-interne")
    d.get_by_label("Adresse e-mail").fill("contact@lido.example")
    d.get_by_label("Mot de passe", exact=True).fill("Nouveau-Mdp-2026")
    d.get_by_role("button", name="Se connecter").click()
    d.wait_for_selector("text=Code de vérification")
    d.screenshot(path=OUT / "19-code-verification.png")
    d.get_by_label("Code à 6 chiffres").fill("111111")
    d.wait_for_selector("text=Code incorrect ou expiré")
    d.get_by_label("Code à 6 chiffres").fill(MFA_CODE)
    d.get_by_role("heading", name="Tableau de bord").wait_for(); d.wait_for_timeout(600)
    check("nouvel appareil : code demandé après le mot de passe, faux code refusé", True)
    d.screenshot(path=OUT / "22-tableau-ordinateur.png", full_page=True)
    d.goto(BASE + "/espace-interne/affiche/vis-0a"); d.wait_for_selector("text=Visuels de ce film"); d.wait_for_timeout(700)
    d.screenshot(path=OUT / "23-fiche-admin-ordinateur.png", full_page=True)
    d.goto(BASE + "/espace-interne/administrateurs"); d.wait_for_selector(".admin-row"); d.wait_for_timeout(400)
    d.screenshot(path=OUT / "24-administrateurs-ordinateur.png", full_page=True)
    d.goto(BASE + "/espace-interne/reglages"); d.wait_for_selector("[data-qr] svg"); d.wait_for_timeout(400)
    d.screenshot(path=OUT / "25-reglages-ordinateur.png", full_page=True)
    d.get_by_role("button", name="Changer de téléphone").click()
    md = d.get_by_role("dialog", name="Changer de téléphone")
    md.locator(".mfa-qr svg").wait_for()
    d.screenshot(path=OUT / "26-changer-de-telephone.png")
    check("ordinateur : QR code à scanner affiché", md.locator(".mfa-qr svg").count() == 1)
    md.locator("#mfa-new").fill(MFA_CODE)
    md.get_by_role("button", name="Activer la double authentification").click()
    d.locator(".toast", has_text="Nouveau téléphone enregistré").wait_for()
    check("changer de téléphone : nouvel appareil actif, l’ancien retiré", len(FACTORS[LIDO]) == 1 and FACTORS[LIDO][0]["status"] == "verified")
    browser.close()

ignored = ("websocket", "realtime", "Failed to load resource")
real = [e for e in errors if not any(x.lower() in e.lower() for x in ignored)]
print("\nErreurs JavaScript / CSP :", real or "aucune")
print(f"\n{sum(c for _, c in checks)}/{len(checks)} vérifications réussies")
sys.exit(0 if all(c for _, c in checks) and not real else 1)
