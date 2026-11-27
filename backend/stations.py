"""
stations.py
-----------
Offline real EV charging station loader and battery-range reachability engine.
Reads real OpenStreetMap (ODbL) station records from data/ev_charging_stations.csv
with zero external API calls.
"""

import csv
import math
from pathlib import Path

STATIONS_CSV = Path(__file__).resolve().parent.parent / "data" / "ev_charging_stations.csv"

# Typical real-world energy efficiency (km per kWh) used as defaults per class.
# Users can override this in the request/UI.
DEFAULT_EFFICIENCY_KM_PER_KWH = {
    "Two-Wheeler": 30.0,
    "Hatchback": 7.5,
    "Sedan": 6.8,
    "SUV": 5.8,
}

ROAD_DETOUR_FACTOR = 1.25  # Straight-line GPS to estimated road distance multiplier
EARTH_RADIUS_KM = 6371.0
COMPASS_DIRS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return great-circle distance in kilometers between two GPS points."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lam = math.radians(lon2 - lon1)
    a = math.sin(d_phi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lam / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def bearing_degrees(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Return initial compass bearing in degrees [0, 360) from point 1 to point 2."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_lam = math.radians(lon2 - lon1)
    y = math.sin(d_lam) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(d_lam)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def compass_label(deg: float) -> str:
    return COMPASS_DIRS[int((deg + 22.5) // 45) % 8]


def _parse_float(value: str) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def load_stations(csv_path: Path = STATIONS_CSV) -> list[dict]:
    """Load real OpenStreetMap charging stations from local CSV."""
    if not csv_path.exists():
        return []

    stations = []
    with csv_path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            lat = _parse_float(row.get("latitude", ""))
            lon = _parse_float(row.get("longitude", ""))
            if lat is None or lon is None:
                continue
            stations.append({
                "osm_id": (row.get("osm_id") or "").strip(),
                "name": (row.get("name") or "EV Charging Station").strip(),
                "operator": (row.get("operator") or "").strip(),
                "address": (row.get("address") or "").strip(),
                "city": (row.get("city") or "").strip(),
                "state": (row.get("state") or "").strip(),
                "latitude": lat,
                "longitude": lon,
                "connectors": (row.get("connectors") or "").strip(),
                "max_power_kw": _parse_float(row.get("max_power_kw", "")),
                "capacity": (row.get("capacity") or "").strip(),
                "access": (row.get("access") or "").strip(),
                "fee": (row.get("fee") or "").strip(),
                "opening_hours": (row.get("opening_hours") or "").strip(),
            })
    return stations


def _merge_colocated(stations: list[dict], threshold_km: float = 0.03) -> list[dict]:
    """
    Collapse co-located OSM nodes/ways with the same name within ~30m into a
    single site entry while keeping the richest real metadata.
    """
    grouped: list[dict] = []
    for st in stations:
        name_key = st["name"].lower()
        merged = False
        for existing in grouped:
            if (
                existing["name"].lower() == name_key
                and haversine_km(existing["latitude"], existing["longitude"], st["latitude"], st["longitude"]) <= threshold_km
            ):
                existing["mapped_points"] += 1
                for field in ("operator", "address", "city", "state", "connectors", "capacity", "access", "fee", "opening_hours"):
                    if not existing[field] and st[field]:
                        existing[field] = st[field]
                if st["max_power_kw"] is not None:
                    if existing["max_power_kw"] is None or st["max_power_kw"] > existing["max_power_kw"]:
                        existing["max_power_kw"] = st["max_power_kw"]
                merged = True
                break
        if not merged:
            grouped.append({**st, "mapped_points": 1})
    return grouped


def find_nearest_stations(
    stations: list[dict],
    latitude: float,
    longitude: float,
    vehicle_type: str,
    battery_capacity_kwh: float,
    current_soc_percent: float,
    efficiency_km_per_kwh: float | None = None,
    reserve_soc_percent: float = 5.0,
    limit: int = 8,
    reachable_only: bool = False,
) -> dict:
    """
    Compute remaining EV range from current battery % and return nearest real
    charging stations annotated with distance, bearing, arrival SOC, and reachability.
    """
    eff = (
        float(efficiency_km_per_kwh)
        if efficiency_km_per_kwh is not None
        else DEFAULT_EFFICIENCY_KM_PER_KWH.get(vehicle_type, 6.8)
    )
    available_energy_kwh = battery_capacity_kwh * (current_soc_percent / 100.0)
    total_range_km = available_energy_kwh * eff
    usable_soc = max(current_soc_percent - reserve_soc_percent, 0.0)
    safe_range_km = battery_capacity_kwh * (usable_soc / 100.0) * eff

    candidates = []
    for st in stations:
        straight_km = haversine_km(latitude, longitude, st["latitude"], st["longitude"])
        est_road_km = straight_km * ROAD_DETOUR_FACTOR
        deg = bearing_degrees(latitude, longitude, st["latitude"], st["longitude"])
        direction = compass_label(deg)

        energy_needed_to_reach = est_road_km / eff
        soc_used = (energy_needed_to_reach / battery_capacity_kwh) * 100.0
        est_arrival_soc = current_soc_percent - soc_used

        if est_road_km <= safe_range_km and current_soc_percent > 0:
            reachability = "REACHABLE"
        elif est_road_km <= total_range_km and current_soc_percent > 0:
            reachability = "CRITICAL_RESERVE"
        else:
            reachability = "OUT_OF_RANGE"

        osm_type, _, osm_num = st["osm_id"].partition("/")
        osm_map_url = (
            f"https://www.openstreetmap.org/?mlat={st['latitude']}&mlon={st['longitude']}#map=16/{st['latitude']}/{st['longitude']}"
        )
        osm_node_url = (
            f"https://www.openstreetmap.org/{osm_type}/{osm_num}"
            if osm_type and osm_num
            else osm_map_url
        )
        directions_url = (
            f"https://www.openstreetmap.org/directions?from={latitude:.6f}%2C{longitude:.6f}"
            f"&to={st['latitude']:.6f}%2C{st['longitude']:.6f}"
        )

        # Relative offsets in km for the offline GPS range radar (east = +x, north = +y)
        lat_rad = math.radians(latitude)
        dx_km = (st["longitude"] - longitude) * 111.32 * math.cos(lat_rad)
        dy_km = (st["latitude"] - latitude) * 110.574

        candidates.append({
            **st,
            "distance_km": round(straight_km, 2),
            "est_road_km": round(est_road_km, 2),
            "bearing_deg": round(deg, 1),
            "direction": direction,
            "dx_km": round(dx_km, 2),
            "dy_km": round(dy_km, 2),
            "reachability": reachability,
            "est_arrival_soc_percent": round(est_arrival_soc, 1),
            "osm_map_url": osm_map_url,
            "osm_node_url": osm_node_url,
            "directions_url": directions_url,
        })

    candidates.sort(key=lambda item: item["distance_km"])
    deduped = _merge_colocated(candidates)

    reachable_stations = [s for s in deduped if s["reachability"] != "OUT_OF_RANGE"]
    comfortable_stations = [s for s in deduped if s["reachability"] == "REACHABLE"]

    filtered = reachable_stations if reachable_only else deduped
    results = filtered[:limit]
    closest = deduped[0] if deduped else None

    if not deduped:
        urgency = "CRITICAL"
        recommendation = "Local station dataset is empty. Run backend/fetch_stations.py to populate real OpenStreetMap stations."
    elif closest["reachability"] == "OUT_OF_RANGE":
        urgency = "CRITICAL"
        recommendation = (
            f"Current battery ({current_soc_percent:.0f}%, ~{total_range_km:.1f} km max range) cannot safely reach "
            f"the nearest mapped station ({closest['name']}, ~{closest['est_road_km']:.1f} km est. road). "
            "Reduce speed, disable HVAC, or arrange a portable/16A domestic socket charge."
        )
    elif current_soc_percent <= 15 or closest["reachability"] == "CRITICAL_RESERVE":
        urgency = "LOW"
        recommendation = (
            f"Battery is low ({current_soc_percent:.0f}%). Head directly to {closest['name']} "
            f"({closest['est_road_km']:.1f} km est. road, {closest['direction']}); "
            f"estimated arrival battery is {max(closest['est_arrival_soc_percent'], 0):.1f}%."
        )
    elif current_soc_percent <= 35:
        urgency = "MODERATE"
        recommendation = (
            f"{len(comfortable_stations)} real charging sites are comfortably within your {safe_range_km:.1f} km safe range. "
            f"Nearest is {closest['name']} ({closest['est_road_km']:.1f} km est. road, {closest['direction']})."
        )
    else:
        urgency = "HEALTHY"
        recommendation = (
            f"Battery is at {current_soc_percent:.0f}% (~{safe_range_km:.1f} km safe range). "
            f"{len(comfortable_stations)} mapped Indian stations are reachable without dipping below your {reserve_soc_percent:.0f}% reserve."
        )

    return {
        "user_location": {
            "latitude": round(latitude, 6),
            "longitude": round(longitude, 6),
        },
        "battery_status": {
            "vehicle_type": vehicle_type,
            "current_soc_percent": round(current_soc_percent, 1),
            "battery_capacity_kwh": round(battery_capacity_kwh, 2),
            "available_energy_kwh": round(available_energy_kwh, 2),
            "efficiency_km_per_kwh": round(eff, 2),
            "reserve_soc_percent": round(reserve_soc_percent, 1),
            "safe_range_km": round(safe_range_km, 1),
            "total_range_km": round(total_range_km, 1),
            "urgency": urgency,
            "recommendation": recommendation,
        },
        "dataset_info": {
            "source": "OpenStreetMap (ODbL) local CSV — India",
            "total_raw_records": len(stations),
            "unique_sites": len(deduped),
            "offline": True,
        },
        "reachable_count": len(reachable_stations),
        "comfortable_count": len(comfortable_stations),
        "nearest_station": closest,
        "stations": results,
    }
