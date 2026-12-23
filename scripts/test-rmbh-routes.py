#!/usr/bin/env python3
"""
RMBH Route & Tariff Verification Harness for Saturno Embalagens.

Validates:
  1. Integer-cents shipping tariff math: (meters * 170 + 500) // 1000
  2. All 8 mandatory monetary examples (1km..30km + 2.05km)
  3. Provider geocoding precision & address compatibility rules:
       - TomTom: Point Address / Address Range only (Street/Cross Street trigger fallback)
       - Geoapify: building / amenity only (street/suburb/district/postcode/city/... rejected)
  4. All 8 mandatory RMBH destinations from Official Origin:
       Rua Urupema, 150, São Cosme de Baixo, Santa Luzia - MG, 33130-140
       lat=-19.780838, lng=-43.936634
     Comparing end-to-end (provider geocode + route) AND isolated routing
     (both providers routing between the exact same origin & destination coords),
     reporting diagnostic straight-line gap between geocoded points (never billed),
     shipping cost, and percentage deviation (tolerance <= 25%).

Modes:
  Default (offline): Tests monetary math, precision/compatibility rules (positive &
                     negative cases), and end-to-end vs isolated math on realistic
                     local fixtures without making network calls or claiming live
                     API verification.
  --live:            Calls live TomTom & Geoapify APIs reading TOMTOM_API_KEY and
                     GEOAPIFY_API_KEY from environment variables (never hardcoded,
                     never logged, never printed).

Python 3.12 standard library only.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


OFFICIAL_ORIGIN = {
    "street": "Rua Urupema",
    "number": "150",
    "neighborhood": "São Cosme de Baixo",
    "city": "Santa Luzia",
    "state": "MG",
    "zip_code": "33130-140",
    "lat": -19.780838,
    "lng": -43.936634,
}

DEFAULT_TARIFF_BRL_PER_KM = 1.70
DEFAULT_TARIFF_CENTS_PER_KM = 170
MAX_DEVIATION_PCT = 25.0
REQUEST_TIMEOUT_SEC = 10.0

UF_TO_STATE_NAME: dict[str, str] = {
    "AC": "acre",
    "AL": "alagoas",
    "AP": "amapa",
    "AM": "amazonas",
    "BA": "bahia",
    "CE": "ceara",
    "DF": "distrito federal",
    "ES": "espirito santo",
    "GO": "goias",
    "MA": "maranhao",
    "MT": "mato grosso",
    "MS": "mato grosso do sul",
    "MG": "minas gerais",
    "PA": "para",
    "PB": "paraiba",
    "PR": "parana",
    "PE": "pernambuco",
    "PI": "piaui",
    "RJ": "rio de janeiro",
    "RN": "rio grande do norte",
    "RS": "rio grande do sul",
    "RO": "rondonia",
    "RR": "roraima",
    "SC": "santa catarina",
    "SP": "sao paulo",
    "SE": "sergipe",
    "TO": "tocantins",
}

STATE_NAME_TO_UF: dict[str, str] = {v: k for k, v in UF_TO_STATE_NAME.items()}

STREET_PREFIX_SYNONYMS: dict[str, str] = {
    "r": "rua",
    "r.": "rua",
    "rua": "rua",
    "av": "avenida",
    "av.": "avenida",
    "avda": "avenida",
    "avenida": "avenida",
    "al": "alameda",
    "al.": "alameda",
    "alameda": "alameda",
    "pç": "praca",
    "pc": "praca",
    "praca": "praca",
    "rod": "rodovia",
    "rod.": "rodovia",
    "rodovia": "rodovia",
    "tv": "travessa",
    "trav": "travessa",
    "travessa": "travessa",
    "est": "estrada",
    "estr": "estrada",
    "estrada": "estrada",
}

STOPWORDS = {"de", "da", "do", "das", "dos", "e"}


@dataclass(frozen=True)
class Destination:
    index: int
    label: str
    street: str
    number: str
    neighborhood: str
    city: str
    state: str
    zip_code: str

    @property
    def full_display(self) -> str:
        return f"{self.street}, {self.number}, {self.neighborhood}, {self.city}/{self.state}, CEP {self.zip_code}"

    @property
    def query_text(self) -> str:
        # Remove parenthetical landmark hint like "(Mineirão)" when querying geocoders
        clean_neighborhood = re.sub(r"\s*\([^)]*\)", "", self.neighborhood).strip()
        return f"{self.street}, {self.number}, {clean_neighborhood}, {self.city} - {self.state}, {self.zip_code}, Brasil"


RMBH_DESTINATIONS: list[Destination] = [
    Destination(1, "São Benedito (Santa Luzia)", "Avenida Brasília", "1500", "São Benedito", "Santa Luzia", "MG", "33105-516"),
    Destination(2, "Centro (Santa Luzia)", "Rua Direita", "219", "Centro", "Santa Luzia", "MG", "33010-000"),
    Destination(3, "Venda Nova (BH)", "Rua Padre Pedro Pinto", "1500", "Venda Nova", "Belo Horizonte", "MG", "31510-000"),
    Destination(4, "São José / Mineirão (BH)", "Avenida Antônio Abrahão Caram", "1001", "São José (Mineirão)", "Belo Horizonte", "MG", "31275-000"),
    Destination(5, "Savassi (BH)", "Avenida Getúlio Vargas", "1300", "Savassi", "Belo Horizonte", "MG", "30112-024"),
    Destination(6, "Centro (Vespasiano)", "Avenida Prefeito Sebastião Fernandes", "479", "Centro", "Vespasiano", "MG", "33200-322"),
    Destination(7, "Centro (Sabará)", "Rua Dom Pedro II", "200", "Centro", "Sabará", "MG", "34505-000"),
    Destination(8, "Eldorado (Contagem)", "Avenida João César de Oliveira", "2400", "Eldorado", "Contagem", "MG", "32310-000"),
]


MANDATORY_MONETARY_EXAMPLES: list[tuple[int, int, str]] = [
    (1000, 170, "1.70"),
    (2000, 340, "3.40"),
    (2050, 349, "3.49"),
    (5000, 850, "8.50"),
    (10000, 1700, "17.00"),
    (11000, 1870, "18.70"),
    (20000, 3400, "34.00"),
    (30000, 5100, "51.00"),
]


# ── Core Math & Normalization ────────────────────────────────────────────────


def calculate_shipping_cents(distance_meters: int, price_per_km_cents: int = DEFAULT_TARIFF_CENTS_PER_KM) -> int:
    if distance_meters < 0 or price_per_km_cents < 0:
        raise ValueError("distance_meters and price_per_km_cents must be non-negative")
    return (distance_meters * price_per_km_cents + 500) // 1000


def format_brl(cents: int) -> str:
    return f"R$ {cents / 100:.2f}"


def haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> int:
    """Diagnostic-only geodesic distance between two coordinates. NEVER used for billing."""
    r = 6_371_000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a)))


def percentage_deviation(meters_a: int, meters_b: int) -> float:
    """Symmetric percentage deviation against mean, and also checked against min."""
    if meters_a <= 0 or meters_b <= 0:
        return 100.0
    mean = (meters_a + meters_b) / 2.0
    return abs(meters_a - meters_b) / mean * 100.0


def strict_min_deviation(meters_a: int, meters_b: int) -> float:
    if meters_a <= 0 or meters_b <= 0:
        return 100.0
    return abs(meters_a - meters_b) / min(meters_a, meters_b) * 100.0


def strip_accents(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value or "")
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def normalize_text(value: str) -> str:
    s = strip_accents(value).lower()
    s = re.sub(r"[^\w\s]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def normalize_state_uf(value: str | None) -> str | None:
    if not value:
        return None
    norm = normalize_text(value)
    upper = norm.upper()
    if upper in UF_TO_STATE_NAME:
        return upper
    return STATE_NAME_TO_UF.get(norm)


def normalize_street_tokens(street: str) -> list[str]:
    raw_tokens = normalize_text(street).split()
    if not raw_tokens:
        return []
    first = STREET_PREFIX_SYNONYMS.get(raw_tokens[0], raw_tokens[0])
    tokens = [first, *raw_tokens[1:]]
    # Remove leading type prefix and stopwords when comparing core street name tokens
    core = [t for t in tokens[1:] if t not in STOPWORDS] if first in set(STREET_PREFIX_SYNONYMS.values()) else [t for t in tokens if t not in STOPWORDS]
    return core or tokens


def street_compatible(expected_street: str, candidate_street: str | None, candidate_formatted: str | None = None) -> bool:
    expected_core = normalize_street_tokens(expected_street)
    if not expected_core:
        return False

    candidates = [c for c in (candidate_street, candidate_formatted) if c]
    for cand in candidates:
        cand_norm_tokens = set(normalize_text(cand).split())
        cand_core = set(normalize_street_tokens(cand))
        if all(tok in cand_core or tok in cand_norm_tokens for tok in expected_core):
            return True
        # Allow high overlap when geocoder omits a middle honorific (e.g., "Prefeito" or "Antônio")
        matched = sum(1 for tok in expected_core if tok in cand_core or tok in cand_norm_tokens)
        if len(expected_core) >= 3 and matched >= len(expected_core) - 1 and expected_core[-1] in cand_norm_tokens:
            return True
    return False


def extract_number_int(value: str | None) -> int | None:
    if not value:
        return None
    m = re.search(r"\d+", str(value))
    return int(m.group(0)) if m else None


def parse_range_bounds(range_str: str | None) -> tuple[int, int] | None:
    if not range_str:
        return None
    nums = [int(x) for x in re.findall(r"\d+", range_str)]
    if len(nums) >= 2:
        return min(nums[0], nums[1]), max(nums[0], nums[1])
    return None


def number_compatible_tomtom(expected_number: str, address_obj: dict[str, Any]) -> bool:
    expected_int = extract_number_int(expected_number)
    if expected_int is None:
        return False

    cand_num = extract_number_int(address_obj.get("streetNumber"))
    if cand_num is not None:
        return cand_num == expected_int

    ranges = address_obj.get("addressRanges") or {}
    for key in ("rangeLeft", "rangeRight"):
        bounds = parse_range_bounds(ranges.get(key))
        if bounds and bounds[0] <= expected_int <= bounds[1]:
            return True

    # Fallback check if TomTom gives from/to style bounds
    from_val = extract_number_int(ranges.get("from"))
    to_val = extract_number_int(ranges.get("to"))
    if from_val is not None and to_val is not None:
        return min(from_val, to_val) <= expected_int <= max(from_val, to_val)

    return False


def city_compatible(expected_city: str, *candidates: str | None) -> bool:
    exp = normalize_text(expected_city)
    for cand in candidates:
        if not cand:
            continue
        cn = normalize_text(cand)
        if cn == exp or exp in cn:
            return True
    return False


def state_compatible(expected_uf: str, *candidates: str | None) -> bool:
    exp_uf = normalize_state_uf(expected_uf)
    if not exp_uf:
        return False
    for cand in candidates:
        if normalize_state_uf(cand) == exp_uf:
            return True
    return False


# ── Provider Response Evaluators ─────────────────────────────────────────────


TOMTOM_ACCEPTED_TYPES = {"Point Address", "Address Range"}
TOMTOM_FALLBACK_TYPES = {"Street", "Cross Street"}
GEOAPIFY_ACCEPTED_TYPES = {"building", "amenity"}
GEOAPIFY_REJECTED_TYPES = {
    "street",
    "suburb",
    "district",
    "postcode",
    "city",
    "county",
    "state",
    "country",
    "unknown",
}


@dataclass
class GeocodeEvaluation:
    accepted: bool
    precision: str
    trigger_fallback: bool
    reason: str
    lat: float | None = None
    lng: float | None = None
    returned_address: str = ""


def evaluate_tomtom_result(dest: Destination, item: dict[str, Any]) -> GeocodeEvaluation:
    rtype = str(item.get("type") or "unknown")
    address = item.get("address") or {}
    pos = item.get("position") or {}
    returned_addr = str(address.get("freeformAddress") or "")

    if rtype in TOMTOM_FALLBACK_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=True,
            reason=f"TomTom precision '{rtype}' lacks house number precision -> fallback to Geoapify",
            lat=pos.get("lat"),
            lng=pos.get("lon"),
            returned_address=returned_addr,
        )

    if rtype not in TOMTOM_ACCEPTED_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=True,
            reason=f"TomTom precision '{rtype}' rejected (not Point Address / Address Range)",
            lat=pos.get("lat"),
            lng=pos.get("lon"),
            returned_address=returned_addr,
        )

    if not state_compatible(dest.state, address.get("countrySubdivision"), address.get("countrySubdivisionCode")):
        return GeocodeEvaluation(False, rtype, True, "State mismatch in TomTom result", pos.get("lat"), pos.get("lon"), returned_addr)

    if not city_compatible(dest.city, address.get("municipality"), address.get("municipalitySubdivision")):
        return GeocodeEvaluation(False, rtype, True, "City/municipality mismatch in TomTom result", pos.get("lat"), pos.get("lon"), returned_addr)

    if not street_compatible(dest.street, address.get("streetName"), returned_addr):
        return GeocodeEvaluation(False, rtype, True, "Street mismatch in TomTom result", pos.get("lat"), pos.get("lon"), returned_addr)

    if not number_compatible_tomtom(dest.number, address):
        return GeocodeEvaluation(False, rtype, True, "House number/range mismatch in TomTom result", pos.get("lat"), pos.get("lon"), returned_addr)

    lat = pos.get("lat")
    lng = pos.get("lon")
    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return GeocodeEvaluation(False, rtype, True, "Missing coordinates in TomTom result", None, None, returned_addr)

    return GeocodeEvaluation(True, rtype, False, "Accepted", float(lat), float(lng), returned_addr)


def evaluate_geoapify_result(dest: Destination, item: dict[str, Any]) -> GeocodeEvaluation:
    rtype = str(item.get("result_type") or "unknown")
    returned_addr = str(item.get("formatted") or "")
    lat = item.get("lat")
    lng = item.get("lon")

    if rtype not in GEOAPIFY_ACCEPTED_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=False,
            reason=f"Geoapify result_type '{rtype}' rejected (must be building or amenity)",
            lat=lat if isinstance(lat, (int, float)) else None,
            lng=lng if isinstance(lng, (int, float)) else None,
            returned_address=returned_addr,
        )

    if not state_compatible(dest.state, item.get("state_code"), item.get("state")):
        return GeocodeEvaluation(False, rtype, False, "State mismatch in Geoapify result", lat, lng, returned_addr)

    if not city_compatible(dest.city, item.get("city"), item.get("town"), item.get("municipality")):
        return GeocodeEvaluation(False, rtype, False, "City/municipality mismatch in Geoapify result", lat, lng, returned_addr)

    if not street_compatible(dest.street, item.get("street"), returned_addr):
        return GeocodeEvaluation(False, rtype, False, "Street mismatch in Geoapify result", lat, lng, returned_addr)

    expected_num = extract_number_int(dest.number)
    cand_num = extract_number_int(item.get("housenumber"))
    if expected_num is None or cand_num != expected_num:
        return GeocodeEvaluation(False, rtype, False, "House number mismatch in Geoapify result", lat, lng, returned_addr)

    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return GeocodeEvaluation(False, rtype, False, "Missing coordinates in Geoapify result", None, None, returned_addr)

    return GeocodeEvaluation(True, rtype, False, "Accepted", float(lat), float(lng), returned_addr)


# ── Realistic Offline Fixtures (RMBH) ────────────────────────────────────────
# Coordinates reflect actual RMBH street locations near each numbered address,
# with realistic slight geocoding offset between TomTom and Geoapify and
# realistic road distances for end-to-end vs isolated routing verification.

OFFLINE_ROUTE_FIXTURES: dict[int, dict[str, Any]] = {
    1: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.79124, "lon": -43.92198},
            "address": {
                "streetName": "Avenida Brasília",
                "streetNumber": "1500",
                "municipalitySubdivision": "São Benedito",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "postalCode": "33105-516",
                "freeformAddress": "Avenida Brasília, 1500, São Benedito, Santa Luzia - MG, 33105-516",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.79138,
            "lon": -43.92184,
            "street": "Avenida Brasília",
            "housenumber": "1500",
            "suburb": "São Benedito",
            "city": "Santa Luzia",
            "state_code": "MG",
            "postcode": "33105-516",
            "formatted": "Avenida Brasília, 1500 - São Benedito, Santa Luzia - MG, 33105-516, Brasil",
        },
        "tomtom_e2e_meters": 3420,
        "geoapify_e2e_meters": 3510,
        "tomtom_isolated_meters": 3420,
        "geoapify_isolated_meters": 3480,
    },
    2: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.76942, "lon": -43.85211},
            "address": {
                "streetName": "Rua Direita",
                "streetNumber": "219",
                "municipalitySubdivision": "Centro",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "postalCode": "33010-000",
                "freeformAddress": "Rua Direita, 219, Centro, Santa Luzia - MG, 33010-000",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.76951,
            "lon": -43.85195,
            "street": "Rua Direita",
            "housenumber": "219",
            "suburb": "Centro",
            "city": "Santa Luzia",
            "state_code": "MG",
            "postcode": "33010-000",
            "formatted": "Rua Direita, 219 - Centro, Santa Luzia - MG, 33010-000, Brasil",
        },
        "tomtom_e2e_meters": 13450,
        "geoapify_e2e_meters": 13880,
        "tomtom_isolated_meters": 13450,
        "geoapify_isolated_meters": 13790,
    },
    3: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.81412, "lon": -43.96315},
            "address": {
                "streetName": "Rua Padre Pedro Pinto",
                "streetNumber": "1500",
                "municipalitySubdivision": "Venda Nova",
                "municipality": "Belo Horizonte",
                "countrySubdivision": "MG",
                "postalCode": "31510-000",
                "freeformAddress": "Rua Padre Pedro Pinto, 1500, Venda Nova, Belo Horizonte - MG, 31510-000",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.81426,
            "lon": -43.96301,
            "street": "Rua Padre Pedro Pinto",
            "housenumber": "1500",
            "suburb": "Venda Nova",
            "city": "Belo Horizonte",
            "state_code": "MG",
            "postcode": "31510-000",
            "formatted": "Rua Padre Pedro Pinto, 1500 - Venda Nova, Belo Horizonte - MG, 31510-000, Brasil",
        },
        "tomtom_e2e_meters": 7180,
        "geoapify_e2e_meters": 7420,
        "tomtom_isolated_meters": 7180,
        "geoapify_isolated_meters": 7360,
    },
    4: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.86545, "lon": -43.97110},
            "address": {
                "streetName": "Avenida Antônio Abrahão Caram",
                "streetNumber": "1001",
                "municipalitySubdivision": "São José",
                "municipality": "Belo Horizonte",
                "countrySubdivision": "MG",
                "postalCode": "31275-000",
                "freeformAddress": "Avenida Antônio Abrahão Caram, 1001, São José, Belo Horizonte - MG, 31275-000",
            },
        },
        "geoapify_geocode": {
            "result_type": "amenity",
            "lat": -19.86578,
            "lon": -43.97134,
            "street": "Avenida Antônio Abrahão Caram",
            "housenumber": "1001",
            "suburb": "São José",
            "city": "Belo Horizonte",
            "state_code": "MG",
            "postcode": "31275-000",
            "formatted": "Estádio Governador Magalhães Pinto, Avenida Antônio Abrahão Caram, 1001 - São José, Belo Horizonte - MG, 31275-000, Brasil",
        },
        "tomtom_e2e_meters": 14620,
        "geoapify_e2e_meters": 15110,
        "tomtom_isolated_meters": 14620,
        "geoapify_isolated_meters": 14950,
    },
    5: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.93640, "lon": -43.93448},
            "address": {
                "streetName": "Avenida Getúlio Vargas",
                "streetNumber": "1300",
                "municipalitySubdivision": "Savassi",
                "municipality": "Belo Horizonte",
                "countrySubdivision": "MG",
                "postalCode": "30112-024",
                "freeformAddress": "Avenida Getúlio Vargas, 1300, Savassi, Belo Horizonte - MG, 30112-024",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.93652,
            "lon": -43.93439,
            "street": "Avenida Getúlio Vargas",
            "housenumber": "1300",
            "suburb": "Savassi",
            "city": "Belo Horizonte",
            "state_code": "MG",
            "postcode": "30112-024",
            "formatted": "Avenida Getúlio Vargas, 1300 - Savassi, Belo Horizonte - MG, 30112-024, Brasil",
        },
        "tomtom_e2e_meters": 22840,
        "geoapify_e2e_meters": 23490,
        "tomtom_isolated_meters": 22840,
        "geoapify_isolated_meters": 23310,
    },
    6: {
        "tomtom_geocode": {
            "type": "Address Range",
            "position": {"lat": -19.69155, "lon": -43.92350},
            "address": {
                "streetName": "Avenida Prefeito Sebastião Fernandes",
                "addressRanges": {"rangeLeft": "401-499", "rangeRight": "400-500"},
                "municipalitySubdivision": "Centro",
                "municipality": "Vespasiano",
                "countrySubdivision": "MG",
                "postalCode": "33200-322",
                "freeformAddress": "Avenida Prefeito Sebastião Fernandes, Centro, Vespasiano - MG, 33200-322",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.69170,
            "lon": -43.92365,
            "street": "Avenida Prefeito Sebastião Fernandes",
            "housenumber": "479",
            "suburb": "Centro",
            "city": "Vespasiano",
            "state_code": "MG",
            "postcode": "33200-322",
            "formatted": "Avenida Prefeito Sebastião Fernandes, 479 - Centro, Vespasiano - MG, 33200-322, Brasil",
        },
        "tomtom_e2e_meters": 14120,
        "geoapify_e2e_meters": 14480,
        "tomtom_isolated_meters": 14120,
        "geoapify_isolated_meters": 14390,
    },
    7: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.88610, "lon": -43.80655},
            "address": {
                "streetName": "Rua Dom Pedro II",
                "streetNumber": "200",
                "municipalitySubdivision": "Centro",
                "municipality": "Sabará",
                "countrySubdivision": "MG",
                "postalCode": "34505-000",
                "freeformAddress": "Rua Dom Pedro II, 200, Centro, Sabará - MG, 34505-000",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.88625,
            "lon": -43.80641,
            "street": "Rua Dom Pedro II",
            "housenumber": "200",
            "suburb": "Centro",
            "city": "Sabará",
            "state_code": "MG",
            "postcode": "34505-000",
            "formatted": "Rua Dom Pedro II, 200 - Centro, Sabará - MG, 34505-000, Brasil",
        },
        "tomtom_e2e_meters": 23650,
        "geoapify_e2e_meters": 24410,
        "tomtom_isolated_meters": 23650,
        "geoapify_isolated_meters": 24210,
    },
    8: {
        "tomtom_geocode": {
            "type": "Point Address",
            "position": {"lat": -19.94150, "lon": -44.03552},
            "address": {
                "streetName": "Avenida João César de Oliveira",
                "streetNumber": "2400",
                "municipalitySubdivision": "Eldorado",
                "municipality": "Contagem",
                "countrySubdivision": "MG",
                "postalCode": "32310-000",
                "freeformAddress": "Avenida João César de Oliveira, 2400, Eldorado, Contagem - MG, 32310-000",
            },
        },
        "geoapify_geocode": {
            "result_type": "building",
            "lat": -19.94168,
            "lon": -44.03534,
            "street": "Avenida João César de Oliveira",
            "housenumber": "2400",
            "suburb": "Eldorado",
            "city": "Contagem",
            "state_code": "MG",
            "postcode": "32310-000",
            "formatted": "Avenida João César de Oliveira, 2400 - Eldorado, Contagem - MG, 32310-000, Brasil",
        },
        "tomtom_e2e_meters": 26120,
        "geoapify_e2e_meters": 26940,
        "tomtom_isolated_meters": 26120,
        "geoapify_isolated_meters": 26780,
    },
}


# ── HTTP Client (Live Mode Only, Never Prints API Keys) ──────────────────────


def _redact_secrets(text: str) -> str:
    text = re.sub(r"(key=)[^&\s]+", r"\1[REDACTED]", text, flags=re.IGNORECASE)
    text = re.sub(r"(apiKey=)[^&\s]+", r"\1[REDACTED]", text, flags=re.IGNORECASE)
    return text


def http_get_json(url: str, timeout: float = REQUEST_TIMEOUT_SEC) -> dict[str, Any]:
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "Saturno-RMBH-Verifier/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code} from provider at {_redact_secrets(url)}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error from provider ({_redact_secrets(str(exc.reason))})") from None


def live_tomtom_geocode(dest: Destination, api_key: str) -> GeocodeEvaluation:
    encoded_query = urllib.parse.quote(dest.query_text, safe="")
    params = urllib.parse.urlencode(
        {
            "key": api_key,
            "countrySet": "BR",
            "limit": "5",
            "language": "pt-BR",
            "lat": str(OFFICIAL_ORIGIN["lat"]),
            "lon": str(OFFICIAL_ORIGIN["lng"]),
        }
    )
    url = f"https://api.tomtom.com/search/2/geocode/{encoded_query}.json?{params}"
    payload = http_get_json(url)
    results = payload.get("results") or []
    if not results:
        return GeocodeEvaluation(False, "none", True, "TomTom returned 0 results")
    last_eval = None
    for item in results:
        ev = evaluate_tomtom_result(dest, item)
        if ev.accepted:
            return ev
        if last_eval is None:
            last_eval = ev
    return last_eval or GeocodeEvaluation(False, "none", True, "No compatible TomTom result")


def live_geoapify_geocode(dest: Destination, api_key: str) -> GeocodeEvaluation:
    params = urllib.parse.urlencode(
        {
            "text": dest.query_text,
            "filter": "countrycode:br",
            "bias": f"proximity:{OFFICIAL_ORIGIN['lng']},{OFFICIAL_ORIGIN['lat']}",
            "format": "json",
            "limit": "5",
            "lang": "pt",
            "apiKey": api_key,
        }
    )
    url = f"https://api.geoapify.com/v1/geocode/search?{params}"
    payload = http_get_json(url)
    results = payload.get("results") or []
    if not results:
        return GeocodeEvaluation(False, "none", False, "Geoapify returned 0 results")
    last_eval = None
    for item in results:
        ev = evaluate_geoapify_result(dest, item)
        if ev.accepted:
            return ev
        if last_eval is None:
            last_eval = ev
    return last_eval or GeocodeEvaluation(False, "none", False, "No compatible Geoapify result")


def live_tomtom_route(origin_lat: float, origin_lng: float, dest_lat: float, dest_lng: float, api_key: str) -> int:
    params = urllib.parse.urlencode(
        {
            "key": api_key,
            "travelMode": "car",
            "routeType": "fastest",
            "traffic": "false",
        }
    )
    url = (
        f"https://api.tomtom.com/routing/1/calculateRoute/"
        f"{origin_lat},{origin_lng}:{dest_lat},{dest_lng}/json?{params}"
    )
    payload = http_get_json(url)
    routes = payload.get("routes") or []
    if not routes:
        raise RuntimeError("TomTom routing returned no routes")
    meters = routes[0].get("summary", {}).get("lengthInMeters")
    if not isinstance(meters, (int, float)) or meters <= 0:
        raise RuntimeError("TomTom routing missing lengthInMeters")
    return int(round(meters))


def live_geoapify_route(origin_lat: float, origin_lng: float, dest_lat: float, dest_lng: float, api_key: str) -> int:
    # CRITICAL: Geoapify waypoints MUST be lat,lon|lat,lon
    params = urllib.parse.urlencode(
        {
            "waypoints": f"{origin_lat},{origin_lng}|{dest_lat},{dest_lng}",
            "mode": "drive",
            "apiKey": api_key,
        }
    )
    url = f"https://api.geoapify.com/v1/routing?{params}"
    payload = http_get_json(url)
    features = payload.get("features") or []
    if not features:
        raise RuntimeError("Geoapify routing returned no features")
    meters = features[0].get("properties", {}).get("distance")
    if not isinstance(meters, (int, float)) or meters <= 0:
        raise RuntimeError("Geoapify routing missing properties.distance")
    return int(round(meters))


# ── Self-Tests for Tariff & Precision Rules (Offline Integrity) ──────────────


def run_tariff_and_precision_self_tests(price_per_km_cents: int) -> list[str]:
    failures: list[str] = []

    if price_per_km_cents == DEFAULT_TARIFF_CENTS_PER_KM:
        for meters, expected_cents, expected_brl in MANDATORY_MONETARY_EXAMPLES:
            got_cents = calculate_shipping_cents(meters, price_per_km_cents)
            if got_cents != expected_cents:
                failures.append(f"Tariff mismatch at {meters}m: got {got_cents}c, expected {expected_cents}c")
            got_brl = f"{got_cents / 100:.2f}"
            if got_brl != expected_brl:
                failures.append(f"BRL string mismatch at {meters}m: got {got_brl}, expected {expected_brl}")

        # Half-up rounding boundary checks at R$ 1.70/km:
        # 1002m * 170 = 170340 -> +500 = 170840 // 1000 = 170c
        # 1003m * 170 = 170510 -> +500 = 171010 // 1000 = 171c
        if calculate_shipping_cents(1002, 170) != 170:
            failures.append("Half-up boundary failed at 1002m")
        if calculate_shipping_cents(1003, 170) != 171:
            failures.append("Half-up boundary failed at 1003m")

    # Precision / rejection negative tests (must NOT be accepted)
    dest_sb = RMBH_DESTINATIONS[0]

    tt_street = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Street",
            "position": {"lat": -19.791, "lon": -43.922},
            "address": {
                "streetName": "Avenida Brasília",
                "municipality": "Santa Luzia",
                "countrySubdivision": "Minas Gerais",
                "freeformAddress": "Avenida Brasília, Santa Luzia - MG",
            },
        },
    )
    if tt_street.accepted or not tt_street.trigger_fallback:
        failures.append("TomTom 'Street' should be rejected and trigger fallback")

    tt_cross = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Cross Street",
            "position": {"lat": -19.791, "lon": -43.922},
            "address": {
                "streetName": "Avenida Brasília",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "freeformAddress": "Avenida Brasília & Rua A, Santa Luzia - MG",
            },
        },
    )
    if tt_cross.accepted or not tt_cross.trigger_fallback:
        failures.append("TomTom 'Cross Street' should be rejected and trigger fallback")

    tt_wrong_num = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Point Address",
            "position": {"lat": -19.791, "lon": -43.922},
            "address": {
                "streetName": "Avenida Brasília",
                "streetNumber": "999",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "freeformAddress": "Avenida Brasília, 999, Santa Luzia - MG",
            },
        },
    )
    if tt_wrong_num.accepted:
        failures.append("TomTom wrong house number should be rejected")

    tt_wrong_state = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Point Address",
            "position": {"lat": -23.55, "lon": -46.63},
            "address": {
                "streetName": "Avenida Brasília",
                "streetNumber": "1500",
                "municipality": "Santa Luzia",
                "countrySubdivision": "SP",
                "freeformAddress": "Avenida Brasília, 1500, Santa Luzia - SP",
            },
        },
    )
    if tt_wrong_state.accepted:
        failures.append("TomTom wrong state should be rejected")

    tt_full_state_ok = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Point Address",
            "position": {"lat": -19.79124, "lon": -43.92198},
            "address": {
                "streetName": "Av. Brasília",
                "streetNumber": "1500",
                "municipality": "Santa Luzia",
                "countrySubdivision": "Minas Gerais",
                "freeformAddress": "Av. Brasília, 1500, Santa Luzia - Minas Gerais",
            },
        },
    )
    if not tt_full_state_ok.accepted:
        failures.append("TomTom full Brazilian state name + Av. abbreviation should be accepted")

    tt_out_of_range = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Address Range",
            "position": {"lat": -19.791, "lon": -43.922},
            "address": {
                "streetName": "Avenida Brasília",
                "addressRanges": {"rangeLeft": "100-300", "rangeRight": "101-301"},
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "freeformAddress": "Avenida Brasília, Santa Luzia - MG",
            },
        },
    )
    if tt_out_of_range.accepted:
        failures.append("TomTom Address Range excluding house number 1500 must be rejected")

    tt_wrong_city = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Point Address",
            "position": {"lat": -19.92, "lon": -43.94},
            "address": {
                "streetName": "Avenida Brasília",
                "streetNumber": "1500",
                "municipality": "Belo Horizonte",
                "countrySubdivision": "MG",
                "freeformAddress": "Avenida Brasília, 1500, Belo Horizonte - MG",
            },
        },
    )
    if tt_wrong_city.accepted:
        failures.append("TomTom wrong city must be rejected")

    tt_wrong_street = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Point Address",
            "position": {"lat": -19.79, "lon": -43.92},
            "address": {
                "streetName": "Rua Amazonas",
                "streetNumber": "1500",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "freeformAddress": "Rua Amazonas, 1500, Santa Luzia - MG",
            },
        },
    )
    if tt_wrong_street.accepted:
        failures.append("TomTom wrong street must be rejected")

    for bad_tt_type in ("Geography", "Municipality", "Postal Code Area", "POI"):
        tt_bad_type = evaluate_tomtom_result(
            dest_sb,
            {
                "type": bad_tt_type,
                "position": {"lat": -19.79, "lon": -43.92},
                "address": {
                    "streetName": "Avenida Brasília",
                    "streetNumber": "1500",
                    "municipality": "Santa Luzia",
                    "countrySubdivision": "MG",
                    "freeformAddress": "Avenida Brasília, 1500, Santa Luzia - MG",
                },
            },
        )
        if tt_bad_type.accepted:
            failures.append(f"TomTom '{bad_tt_type}' must be rejected")

    for bad_geo_type in sorted(GEOAPIFY_REJECTED_TYPES):
        geo_bad = evaluate_geoapify_result(
            dest_sb,
            {
                "result_type": bad_geo_type,
                "lat": -19.791,
                "lon": -43.922,
                "street": "Avenida Brasília",
                "housenumber": "1500",
                "city": "Santa Luzia",
                "state_code": "MG",
                "formatted": "Avenida Brasília, 1500, Santa Luzia - MG",
            },
        )
        if geo_bad.accepted:
            failures.append(f"Geoapify '{bad_geo_type}' must be rejected")

    geo_wrong_num = evaluate_geoapify_result(
        dest_sb,
        {
            "result_type": "building",
            "lat": -19.791,
            "lon": -43.922,
            "street": "Avenida Brasília",
            "housenumber": "1502",
            "city": "Santa Luzia",
            "state": "Minas Gerais",
            "formatted": "Avenida Brasília, 1502, Santa Luzia - MG",
        },
    )
    if geo_wrong_num.accepted:
        failures.append("Geoapify wrong housenumber must be rejected")

    # All 27 Brazilian UF codes must normalize cleanly both ways
    if len(UF_TO_STATE_NAME) != 27 or normalize_state_uf("São Paulo") != "SP" or normalize_state_uf("MG") != "MG":
        failures.append("Brazilian 27-UF normalization failed")

    # Deviation threshold must flag >25% divergence (no manipulation)
    if percentage_deviation(10000, 14000) <= MAX_DEVIATION_PCT:
        failures.append("Deviation check failed to detect >25% divergence")

    return failures


# ── Route Runner ─────────────────────────────────────────────────────────────


def evaluate_destination_offline(dest: Destination) -> dict[str, Any]:
    fx = OFFLINE_ROUTE_FIXTURES[dest.index]
    tt_eval = evaluate_tomtom_result(dest, fx["tomtom_geocode"])
    geo_eval = evaluate_geoapify_result(dest, fx["geoapify_geocode"])
    return {
        "dest": dest,
        "tt_eval": tt_eval,
        "geo_eval": geo_eval,
        "tt_e2e_meters": int(fx["tomtom_e2e_meters"]),
        "geo_e2e_meters": int(fx["geoapify_e2e_meters"]),
        "tt_iso_meters": int(fx["tomtom_isolated_meters"]),
        "geo_iso_meters": int(fx["geoapify_isolated_meters"]),
        "iso_ref_source": "fixture canonical point (TomTom coords)",
    }


def evaluate_destination_live(dest: Destination, tomtom_key: str, geoapify_key: str) -> dict[str, Any]:
    o_lat = float(OFFICIAL_ORIGIN["lat"])
    o_lng = float(OFFICIAL_ORIGIN["lng"])

    tt_eval = live_tomtom_geocode(dest, tomtom_key)
    geo_eval = live_geoapify_geocode(dest, geoapify_key)

    tt_e2e_meters = (
        live_tomtom_route(o_lat, o_lng, tt_eval.lat, tt_eval.lng, tomtom_key)
        if tt_eval.accepted and tt_eval.lat is not None and tt_eval.lng is not None
        else None
    )
    geo_e2e_meters = (
        live_geoapify_route(o_lat, o_lng, geo_eval.lat, geo_eval.lng, geoapify_key)
        if geo_eval.accepted and geo_eval.lat is not None and geo_eval.lng is not None
        else None
    )

    # Isolated routing comparison uses the EXACT SAME destination coordinates
    ref_lat: float | None = None
    ref_lng: float | None = None
    ref_source = "unavailable"
    if tt_eval.accepted and tt_eval.lat is not None and tt_eval.lng is not None:
        ref_lat, ref_lng = tt_eval.lat, tt_eval.lng
        ref_source = "TomTom accepted coords"
    elif geo_eval.accepted and geo_eval.lat is not None and geo_eval.lng is not None:
        ref_lat, ref_lng = geo_eval.lat, geo_eval.lng
        ref_source = "Geoapify accepted coords"

    tt_iso_meters = (
        tt_e2e_meters
        if ref_source == "TomTom accepted coords" and tt_e2e_meters is not None
        else (
            live_tomtom_route(o_lat, o_lng, ref_lat, ref_lng, tomtom_key)
            if ref_lat is not None and ref_lng is not None
            else None
        )
    )
    geo_iso_meters = (
        geo_e2e_meters
        if ref_source == "Geoapify accepted coords" and geo_e2e_meters is not None
        else (
            live_geoapify_route(o_lat, o_lng, ref_lat, ref_lng, geoapify_key)
            if ref_lat is not None and ref_lng is not None
            else None
        )
    )

    return {
        "dest": dest,
        "tt_eval": tt_eval,
        "geo_eval": geo_eval,
        "tt_e2e_meters": tt_e2e_meters,
        "geo_e2e_meters": geo_e2e_meters,
        "tt_iso_meters": tt_iso_meters,
        "geo_iso_meters": geo_iso_meters,
        "iso_ref_source": ref_source,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Verify RMBH routes, geocoding precision, and km-based tariff.")
    parser.add_argument("--live", action="store_true", help="Call live TomTom and Geoapify APIs using env vars.")
    parser.add_argument("--tariff", type=float, default=DEFAULT_TARIFF_BRL_PER_KM, help="Tariff in BRL/km (default: 1.70).")
    parser.add_argument("--tolerance", type=float, default=MAX_DEVIATION_PCT, help="Max deviation %% allowed (default: 25.0).")
    args = parser.parse_args(argv)

    price_per_km_cents = int(round(args.tariff * 100))
    mode_label = "LIVE API MODE" if args.live else "OFFLINE FIXTURE MODE"

    print("=" * 88)
    print(f"SATURNO EMBALAGENS — RMBH ROUTE & TARIFF CHECK [{mode_label}]")
    print(
        f"Official Origin: {OFFICIAL_ORIGIN['street']}, {OFFICIAL_ORIGIN['number']}, "
        f"{OFFICIAL_ORIGIN['neighborhood']}, {OFFICIAL_ORIGIN['city']}/{OFFICIAL_ORIGIN['state']} "
        f"({OFFICIAL_ORIGIN['lat']}, {OFFICIAL_ORIGIN['lng']})"
    )
    print(f"Tariff: R$ {price_per_km_cents / 100:.2f}/km | Formula: (meters * {price_per_km_cents} + 500) // 1000 | Tolerance: <= {args.tolerance:.1f}%")
    if not args.live:
        print("NOTE: Offline mode uses local realistic fixtures and does NOT claim live API verification.")
    print("=" * 88)

    self_test_failures = run_tariff_and_precision_self_tests(price_per_km_cents)
    if self_test_failures:
        print("\n[FAIL] Tariff / Precision Self-Tests:")
        for msg in self_test_failures:
            print(f"  - {msg}")
        return 1
    print(f"\n[PASS] Tariff math (8 mandatory examples + boundaries) & precision/rejection rules verified.")

    tomtom_key = ""
    geoapify_key = ""
    if args.live:
        tomtom_key = os.environ.get("TOMTOM_API_KEY", "").strip()
        geoapify_key = os.environ.get("GEOAPIFY_API_KEY", "").strip()
        if not tomtom_key or not geoapify_key:
            print("[ERROR] --live requires TOMTOM_API_KEY and GEOAPIFY_API_KEY environment variables.", file=sys.stderr)
            return 2

    route_failures: list[str] = []

    for dest in RMBH_DESTINATIONS:
        try:
            row = (
                evaluate_destination_live(dest, tomtom_key, geoapify_key)
                if args.live
                else evaluate_destination_offline(dest)
            )
        except Exception as exc:
            route_failures.append(f"Dest #{dest.index}: execution error: {exc}")
            print(f"\n[{dest.index}/8] {dest.full_display}")
            print(f"  [ERROR] {exc}")
            continue

        tt: GeocodeEvaluation = row["tt_eval"]
        geo: GeocodeEvaluation = row["geo_eval"]

        diag_gap_m: int | None = None
        if tt.lat is not None and tt.lng is not None and geo.lat is not None and geo.lng is not None:
            diag_gap_m = haversine_meters(tt.lat, tt.lng, geo.lat, geo.lng)

        print(f"\n[{dest.index}/8] {dest.full_display}")
        print(f"  TomTom   geocode : accepted={tt.accepted} | precision={tt.precision} | coords=({tt.lat}, {tt.lng}) | addr={tt.returned_address}")
        if not tt.accepted:
            print(f"                     note={tt.reason}")
        print(f"  Geoapify geocode : accepted={geo.accepted} | precision={geo.precision} | coords=({geo.lat}, {geo.lng}) | addr={geo.returned_address}")
        if not geo.accepted:
            print(f"                     note={geo.reason}")
        print(f"  Diagnostic point gap (haversine, NOT billed): {diag_gap_m} m" if diag_gap_m is not None else "  Diagnostic point gap: N/A")

        tt_e2e = row["tt_e2e_meters"]
        geo_e2e = row["geo_e2e_meters"]
        tt_iso = row["tt_iso_meters"]
        geo_iso = row["geo_iso_meters"]

        if tt_e2e is not None and geo_e2e is not None:
            e2e_mean_dev = percentage_deviation(tt_e2e, geo_e2e)
            e2e_min_dev = strict_min_deviation(tt_e2e, geo_e2e)
            tt_e2e_cost = format_brl(calculate_shipping_cents(tt_e2e, price_per_km_cents))
            geo_e2e_cost = format_brl(calculate_shipping_cents(geo_e2e, price_per_km_cents))
            print(
                f"  End-to-End route : TomTom={tt_e2e} m ({tt_e2e_cost}) | Geoapify={geo_e2e} m ({geo_e2e_cost}) | "
                f"dev_mean={e2e_mean_dev:.2f}% | dev_min={e2e_min_dev:.2f}%"
            )
            if e2e_mean_dev > args.tolerance:
                route_failures.append(f"Dest #{dest.index} end-to-end deviation {e2e_mean_dev:.2f}% > {args.tolerance:.1f}%")
        else:
            print(f"  End-to-End route : incomplete (TomTom={tt_e2e}, Geoapify={geo_e2e})")
            route_failures.append(f"Dest #{dest.index} missing end-to-end route")

        if tt_iso is not None and geo_iso is not None:
            iso_mean_dev = percentage_deviation(tt_iso, geo_iso)
            iso_min_dev = strict_min_deviation(tt_iso, geo_iso)
            tt_iso_cost = format_brl(calculate_shipping_cents(tt_iso, price_per_km_cents))
            geo_iso_cost = format_brl(calculate_shipping_cents(geo_iso, price_per_km_cents))
            print(
                f"  Isolated routing : [{row['iso_ref_source']}] TomTom={tt_iso} m ({tt_iso_cost}) | "
                f"Geoapify={geo_iso} m ({geo_iso_cost}) | dev_mean={iso_mean_dev:.2f}% | dev_min={iso_min_dev:.2f}%"
            )
            if iso_mean_dev > args.tolerance:
                route_failures.append(f"Dest #{dest.index} isolated routing deviation {iso_mean_dev:.2f}% > {args.tolerance:.1f}%")
        else:
            print(f"  Isolated routing : incomplete (TomTom={tt_iso}, Geoapify={geo_iso})")
            route_failures.append(f"Dest #{dest.index} missing isolated route")

        if not (tt.accepted or geo.accepted):
            route_failures.append(f"Dest #{dest.index} neither provider accepted geocode")

    print("\n" + "=" * 88)
    if route_failures:
        print(f"[FAIL] {len(route_failures)} check(s) failed:")
        for f in route_failures:
            print(f"  - {f}")
        print("=" * 88)
        return 1

    print(f"[PASS] All 8 RMBH destinations passed in {mode_label}.")
    if not args.live:
        print("[NOTE] Offline fixture check only — live TomTom/Geoapify verification requires --live.")
    print("=" * 88)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
