"""Seeds demo data through the running HTTP API for Playwright E2E checks."""
import struct
import zlib

import requests

B = "http://127.0.0.1:8000"


def make_png(w=8, h=8):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + b"\x28\x78\xdc" * w for _ in range(h))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def login(username, password):
    r = requests.post(
        B + "/auth/login",
        json={"username_or_email": username, "password": password},
        timeout=30,
    )
    r.raise_for_status()
    return r.json()["access_token"]


def api(token, method, path, **kwargs):
    headers = {"Authorization": "Bearer " + token, **kwargs.pop("headers", {})}
    r = requests.request(method, B + path, headers=headers, timeout=30, **kwargs)
    print(method, path, r.status_code)
    r.raise_for_status()
    return r


def main():
    admin_tok = login("admin", "admin123")
    staff_tok = login("staff", "staff123")

    api(admin_tok, "POST", "/suppliers", json={"name": "NCC Ánh Dương", "phone": "0909"})

    # Upload a real product image (re-encoded to WebP by the backend)
    img_res = api(
        admin_tok,
        "POST",
        "/items/upload-image",
        files={"file": ("paper-a4.png", make_png(16, 16), "image/png")},
    )
    a4_image_url = img_res.json()["image_url"]

    items = [
        {
            "name": "Giấy A4",
            "sku": "A4",
            "unit": "ram",
            "price": 65000,
            "purchase_price": 60000,
            "category": "VPP",
            "min_stock": 5,
            "expiry_date": "2027-12-31",
            "image_url": a4_image_url,
        },
        {
            "name": "Bút bi",
            "sku": "BB",
            "unit": "cây",
            "price": 5000,
            "purchase_price": 4000,
            "category": "VPP",
            "min_stock": 50,
        },
        {
            "name": "Chuột",
            "sku": "MS",
            "unit": "cái",
            "price": 120000,
            "purchase_price": 90000,
            "category": "Điện tử",
            "min_stock": 3,
        },
    ]
    for it in items:
        api(admin_tok, "POST", "/items", json=it)

    api(
        admin_tok,
        "POST",
        "/warehouses",
        json={
            "name": "Kho chính",
            "code": "K1",
            "managers": [{"email": "admin@example.com", "position": "Chủ kho"}],
        },
    )
    api(
        admin_tok,
        "POST",
        "/stock/in",
        json={
            "warehouse_code": "K1",
            "supplier": "NCC Ánh Dương",
            "date": "2026-11-20",
            "items": [
                {"item_id": "1", "item_code": "A4", "item_name": "Giấy A4", "quantity": 20, "unit": "ram", "price": 60000},
                {"item_id": "2", "item_code": "BB", "item_name": "Bút bi", "quantity": 30, "unit": "cây", "price": 4000},
            ],
        },
    )
    api(
        admin_tok,
        "POST",
        "/stock/out",
        json={
            "warehouse_code": "K1",
            "recipient": "Khách",
            "purpose": "Bán hàng",
            "date": "2026-11-22",
            "items": [
                {"item_id": "1", "item_code": "A4", "item_name": "Giấy A4", "quantity": 18, "unit": "ram", "sell_price": 70000},
            ],
        },
    )

    # Seed an accepted direct realtime conversation between admin and staff for AuthenticatedMedia E2E
    conv = api(admin_tok, "POST", "/rt/conversations/direct", json={"email": "staff@example.com"}).json()
    conv_id = conv["conversation_id"]
    api(staff_tok, "POST", f"/rt/conversations/{conv_id}/accept")


if __name__ == "__main__":
    main()
