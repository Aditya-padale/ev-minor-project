"""
fetch_stations.py
-----------------
One-time / manual offline data builder that downloads real EV charging station
locations in India from OpenStreetMap (ODbL open data, no API key required)
and saves them locally to data/ev_charging_stations.csv.

Once generated, the VOLTA Flask app reads exclusively from this local CSV
and performs zero external API calls at runtime.
"""

import csv
import json
import re
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT_CSV = HERE.parent / "data" / "ev_charging_stations.csv"

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

QUERY = """
[out:json][timeout:120];
area["ISO3166-1"="IN"]->.india;
(
  nwr["amenity"="charging_station"](area.india);
);
out center tags;
""".strip()

SOCKET_LABELS = {
    "type2": "Type 2 (AC)",
    "type2_combo": "CCS2 (DC)",
    "ccs": "CCS2 (DC)",
    "chademo": "CHAdeMO",
    "schuko": "Schuko / 16A",
    "domestic_ef": "16A Socket",
    "type1": "Type 1",
    "gbt_dc": "GB/T DC",
    "bharat_ac001": "Bharat AC-001",
    "bharat_dc001": "Bharat DC-001",
    "ather": "Ather Grid",
    "ola": "Ola Hypercharger",
}


def parse_power_kw(raw: str) -> float | None:
    if not raw:
        return None
    text = raw.strip().lower()
    m = re.search(r"(\d+(?:\.\d+)?)\s*(kw|w)?", text)
    if not m:
        return None
    val = float(m.group(1))
    unit = m.group(2)
    if unit == "w":
        val /= 1000.0
    elif unit is None and val > 500:
        # Unlikely >500 kW for EV sockets; OSM contributors sometimes omit 'W'
        val /= 1000.0
    if 0.1 <= val <= 500:
        return round(val, 2)
    return None


def extract_sockets_and_power(tags: dict) -> tuple[str, str]:
    connectors = []
    powers = []
    for k, v in tags.items():
        if k.startswith("socket:"):
            parts = k.split(":")
            sock_key = parts[1]
            if len(parts) == 2 and v not in ("no", "0", "false"):
                label = SOCKET_LABELS.get(sock_key, sock_key.replace("_", " ").upper())
                if v not in ("yes", "true", ""):
                    connectors.append(f"{label} x{v}")
                else:
                    connectors.append(label)
            elif len(parts) == 3 and parts[2] == "output":
                kw = parse_power_kw(v)
                if kw is not None:
                    powers.append(kw)
    for k in ("maxpower", "power", "charging_station:output", "output"):
        if k in tags:
            kw = parse_power_kw(tags[k])
            if kw is not None:
                powers.append(kw)
    max_kw = str(max(powers)) if powers else ""
    return "; ".join(dict.fromkeys(connectors)), max_kw


def build_address(tags: dict) -> tuple[str, str, str]:
    city = (
        tags.get("addr:city")
        or tags.get("addr:town")
        or tags.get("addr:village")
        or tags.get("addr:suburb")
        or ""
    ).strip()
    state = tags.get("addr:state", "").strip()
    if tags.get("addr:full"):
        return tags["addr:full"].strip(), city, state
    parts = [
        tags.get("addr:housename", ""),
        tags.get("addr:housenumber", ""),
        tags.get("addr:street", ""),
        tags.get("addr:place", ""),
        tags.get("addr:suburb", ""),
        city,
        state,
        tags.get("addr:postcode", ""),
    ]
    cleaned = []
    for p in parts:
        p = p.strip()
        if p and p not in cleaned:
            cleaned.append(p)
    return ", ".join(cleaned), city, state


def fetch_overpass() -> dict:
    body = urllib.parse.urlencode({"data": QUERY}).encode("utf-8")
    last_err = None
    for url in OVERPASS_URLS:
        try:
            req = urllib.request.Request(
                url,
                data=body,
                headers={"User-Agent": "VOLTA-EV-MinorProject/1.0 (OpenStreetMap ODbL)"},
            )
            with urllib.request.urlopen(req, timeout=130) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"All Overpass endpoints failed: {last_err}")


def main():
    print("Downloading real EV charging stations in India from OpenStreetMap...")
    data = fetch_overpass()
    elements = data.get("elements", [])
    print(f"Received {len(elements)} raw OSM elements.")

    OUT_CSV.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    seen = set()

    for el in elements:
        tags = el.get("tags") or {}
        lat = el.get("lat") if "lat" in el else (el.get("center") or {}).get("lat")
        lon = el.get("lon") if "lon" in el else (el.get("center") or {}).get("lon")
        if lat is None or lon is None:
            continue

        osm_id = f"{el.get('type', 'node')}/{el.get('id')}"
        if osm_id in seen:
            continue
        seen.add(osm_id)

        operator = (
            tags.get("operator")
            or tags.get("brand")
            or tags.get("network")
            or ""
        ).strip()
        name = (tags.get("name") or "").strip()
        if not name:
            name = f"{operator} Charging Station" if operator else "EV Charging Station"

        address, city, state = build_address(tags)
        connectors, max_kw = extract_sockets_and_power(tags)

        rows.append({
            "osm_id": osm_id,
            "name": name,
            "operator": operator,
            "address": address,
            "city": city,
            "state": state,
            "latitude": round(float(lat), 6),
            "longitude": round(float(lon), 6),
            "connectors": connectors,
            "max_power_kw": max_kw,
            "capacity": tags.get("capacity", "").strip(),
            "access": tags.get("access", "").strip(),
            "fee": tags.get("fee", "").strip(),
            "opening_hours": tags.get("opening_hours", "").strip(),
        })

    fieldnames = [
        "osm_id",
        "name",
        "operator",
        "address",
        "city",
        "state",
        "latitude",
        "longitude",
        "connectors",
        "max_power_kw",
        "capacity",
        "access",
        "fee",
        "opening_hours",
    ]
    with OUT_CSV.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)

    print(f"Saved {len(rows)} real EV charging stations to {OUT_CSV}")


if __name__ == "__main__":
    main()
