#!/usr/bin/env python3
"""
RMBH Route & Tariff Verification Harness for Saturno Embalagens.

Faithfully mirrors `supabase/functions/_shared/shipping.ts` in:
  1. Integer-cents shipping tariff math: (meters * 170 + 500) // 1000
  2. Official origin:
       Rua Urupema, 150, São Cosme de Baixo, Santa Luzia - MG, 33130-140
       lat=-19.780838, lng=-43.936634
  3. Geocode query formatting (`buildGeocodeQuery`), street/city/state/house-number
     compatibility validation, strict precision rules, and locality tie-breaking
     (class rank + CEP/bairro score across returned candidates):
       - TomTom: Point Address > Address Range (Street/Cross Street trigger fallback)
       - Geoapify: building > amenity (street/suburb/district/postcode/city/... rejected)
  4. Routing parameters:
       - TomTom: travelMode=car, routeType=fastest, traffic=false
       - Geoapify: mode=drive, type=balanced, traffic=free_flow
  5. All 8 mandatory RMBH destinations comparing end-to-end (provider geocode +
     route) AND isolated routing (exact same coordinates on both providers),
     reporting returned postal code, diagnostic straight-line gap (with >300m
     warning, never billed), absolute delta (m / R$), shipping cost, and
     combined route tolerance:
       - dev_mean <= 25.0% OR (min(d1, d2) < 3000m AND |d1 - d2| <= 600m)
       (short-route rule applies to isolated routing and to end-to-end only
       when diagnostic geocode gap <= 300m).

Modes:
  Default (offline): Tests monetary math, precision/compatibility/tie-break rules
                     (positive & negative cases), and end-to-end vs isolated math
                     on realistic local fixtures without making network calls or
                     claiming live API verification.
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
SHORT_ROUTE_THRESHOLD_METERS = 3000
SHORT_ROUTE_MAX_ABS_DIFF_METERS = 600
GEOCODE_GAP_WARNING_METERS = 300
REQUEST_TIMEOUT_SEC = 8.0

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

STREET_TYPE_EXPANSIONS: dict[str, str] = {
    "r": "rua",
    "av": "avenida",
    "avd": "avenida",
    "avda": "avenida",
    "al": "alameda",
    "pc": "praca",
    "pca": "praca",
    "tv": "travessa",
    "trav": "travessa",
    "rod": "rodovia",
    "est": "estrada",
    "estr": "estrada",
    "lg": "largo",
    "lgo": "largo",
    "bc": "beco",
    "vl": "vila",
    "cj": "conjunto",
    "jd": "jardim",
    "pq": "parque",
}

STREET_TYPE_SET = {
    "rua",
    "avenida",
    "alameda",
    "praca",
    "travessa",
    "rodovia",
    "estrada",
    "largo",
    "beco",
    "viela",
    "via",
    "servidao",
}

STREET_TOKEN_EXPANSIONS: dict[str, str] = {
    "pref": "prefeito",
    "pres": "presidente",
    "prof": "professor",
    "profa": "professora",
    "dr": "doutor",
    "dra": "doutora",
    "sr": "senhor",
    "sra": "senhora",
    "nsra": "nossa senhora",
    "pe": "padre",
    "sta": "santa",
    "sto": "santo",
    "cel": "coronel",
    "gal": "general",
    "gen": "general",
    "maj": "major",
    "cap": "capitao",
    "ten": "tenente",
    "sgt": "sargento",
    "sarg": "sargento",
    "dep": "deputado",
    "sen": "senador",
    "gov": "governador",
    "ver": "vereador",
    "eng": "engenheiro",
    "arq": "arquiteto",
    "mons": "monsenhor",
    "des": "desembargador",
    "com": "comandante",
    "brig": "brigadeiro",
    "alm": "almirante",
    "mal": "marechal",
    "visc": "visconde",
}

STREET_STOPWORDS = {"de", "da", "do", "das", "dos", "e", "a", "o"}

STREET_HONORIFICS = {
    "prefeito",
    "presidente",
    "professor",
    "professora",
    "doutor",
    "doutora",
    "senhor",
    "senhora",
    "padre",
    "coronel",
    "general",
    "major",
    "capitao",
    "tenente",
    "sargento",
    "deputado",
    "senador",
    "governador",
    "vereador",
    "engenheiro",
    "arquiteto",
    "monsenhor",
    "desembargador",
    "comandante",
    "brigadeiro",
    "almirante",
    "marechal",
    "visconde",
    "dom",
}

ROMAN_OR_NUMERAL_RE = re.compile(
    r"^(?:\d+|(?:i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii|xiii|xiv|xv|xx))$",
    re.IGNORECASE,
)


def clean_zip_digits(zip_code: Any) -> str:
    if not isinstance(zip_code, (str, int)):
        return ""
    return re.sub(r"\D", "", str(zip_code))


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
        # Exact mirror of buildGeocodeQuery() in supabase/functions/_shared/shipping.ts
        zip_digits = clean_zip_digits(self.zip_code)
        formatted_zip = (
            f"{zip_digits[:5]}-{zip_digits[5:]}" if len(zip_digits) == 8 else zip_digits
        )
        state_uf = normalize_state_uf(self.state) or self.state.strip()
        street_and_number = ", ".join(
            p for p in (self.street.strip(), self.number.strip()) if p
        )
        return ", ".join(
            p
            for p in (
                street_and_number,
                self.neighborhood.strip(),
                self.city.strip(),
                state_uf,
                formatted_zip,
                "Brasil",
            )
            if p
        )


RMBH_DESTINATIONS: list[Destination] = [
    Destination(1, "São Benedito (Santa Luzia)", "Avenida Brasília", "1500", "São Benedito", "Santa Luzia", "MG", "33105-516"),
    Destination(2, "Centro (Santa Luzia)", "Rua Direita", "219", "Centro", "Santa Luzia", "MG", "33010-000"),
    Destination(3, "Venda Nova (BH)", "Rua Padre Pedro Pinto", "1500", "Venda Nova", "Belo Horizonte", "MG", "31615-310"),
    Destination(4, "São Luiz / Mineirão (BH)", "Avenida Antônio Abrahão Caram", "1001", "São Luiz", "Belo Horizonte", "MG", "31275-202"),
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


# ── Core Math & Normalization (1:1 Mirror of _shared/shipping.ts) ────────────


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
    """Symmetric percentage deviation against mean."""
    if meters_a <= 0 or meters_b <= 0:
        return 100.0
    mean = (meters_a + meters_b) / 2.0
    return abs(meters_a - meters_b) / mean * 100.0


def strict_min_deviation(meters_a: int, meters_b: int) -> float:
    if meters_a <= 0 or meters_b <= 0:
        return 100.0
    return abs(meters_a - meters_b) / min(meters_a, meters_b) * 100.0


def is_geocode_gap_warning(
    diag_gap_m: int | None,
    threshold_m: int = GEOCODE_GAP_WARNING_METERS,
) -> bool:
    """Returns True when diagnostic geocode divergence exceeds threshold_m (> 300m)."""
    return diag_gap_m is not None and diag_gap_m > threshold_m


def evaluate_route_tolerance(
    meters_a: int,
    meters_b: int,
    *,
    max_deviation_pct: float = MAX_DEVIATION_PCT,
    short_route_threshold_m: int = SHORT_ROUTE_THRESHOLD_METERS,
    short_route_max_abs_diff_m: int = SHORT_ROUTE_MAX_ABS_DIFF_METERS,
    diag_gap_m: int | None = None,
    require_geocode_gap_within_limit: bool = False,
    geocode_gap_limit_m: int = GEOCODE_GAP_WARNING_METERS,
) -> tuple[bool, bool, str]:
    """
    Evaluate combined comparative test tolerance (NEVER alters production billing):
      1. dev_mean <= max_deviation_pct (default 25.0%) -> passed via percentage
      2. Else if min(a, b) < 3000m AND |a - b| <= 600m:
         - In isolated routing (require_geocode_gap_within_limit=False): approved via short-route rule
         - In end-to-end routing (require_geocode_gap_within_limit=True): requires diag_gap_m <= 300m
    Returns: (passed, used_short_route_rule, reason)
    """
    if meters_a <= 0 or meters_b <= 0:
        return False, False, "invalid non-positive distance"

    dev_mean = percentage_deviation(meters_a, meters_b)
    if dev_mean <= max_deviation_pct:
        return True, False, f"dev_mean={dev_mean:.2f}% <= {max_deviation_pct:.1f}%"

    abs_diff = abs(meters_a - meters_b)
    min_dist = min(meters_a, meters_b)
    if min_dist < short_route_threshold_m and abs_diff <= short_route_max_abs_diff_m:
        if require_geocode_gap_within_limit and (
            diag_gap_m is None or diag_gap_m > geocode_gap_limit_m
        ):
            gap_desc = f"{diag_gap_m}m" if diag_gap_m is not None else "N/A"
            return (
                False,
                False,
                f"dev_mean={dev_mean:.2f}% > {max_deviation_pct:.1f}% and short-route fallback blocked by geocode gap ({gap_desc} > {geocode_gap_limit_m}m)",
            )
        return (
            True,
            True,
            f"approved via short-route tolerance (min={min_dist}m < {short_route_threshold_m}m and delta={abs_diff}m <= {short_route_max_abs_diff_m}m)",
        )

    return (
        False,
        False,
        f"dev_mean={dev_mean:.2f}% > {max_deviation_pct:.1f}% (short-route rule not met: min={min_dist}m, delta={abs_diff}m)",
    )


def strip_accents_lower(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value or "")
    s = "".join(ch for ch in nfkd if not unicodedata.combining(ch)).lower()
    s = re.sub(r"[ºª°]", " ", s)
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def normalize_state_uf(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = strip_accents_lower(value)
    if not cleaned:
        return None
    if cleaned.startswith("br "):
        cleaned = cleaned[3:].strip()
    upper = cleaned.upper()
    if len(upper) == 2 and upper in UF_TO_STATE_NAME:
        return upper
    return STATE_NAME_TO_UF.get(cleaned)


def normalize_street_name(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    basic = strip_accents_lower(raw)
    if not basic:
        return ""
    raw_tokens = [t for t in basic.split(" ") if t]
    expanded: list[str] = []
    i = 0
    while i < len(raw_tokens):
        token = raw_tokens[i]
        if i == 0 and token in STREET_TYPE_EXPANSIONS:
            expanded.append(STREET_TYPE_EXPANSIONS[token])
            i += 1
            continue
        if token == "n" and i + 1 < len(raw_tokens) and raw_tokens[i + 1] == "sra":
            expanded.extend(["nossa", "senhora"])
            i += 2
            continue
        if token in STREET_TOKEN_EXPANSIONS:
            expanded.extend(part for part in STREET_TOKEN_EXPANSIONS[token].split(" ") if part)
            i += 1
            continue
        expanded.append(token)
        i += 1
    return " ".join(expanded)


def split_street_parts(normalized_street: str) -> tuple[str | None, list[str]]:
    tokens = [t for t in normalized_street.split(" ") if t]
    if not tokens:
        return None, []
    street_type: str | None = None
    rest = tokens
    if tokens[0] in STREET_TYPE_SET:
        street_type = tokens[0]
        rest = tokens[1:]
    core_tokens = [t for t in rest if t not in STREET_STOPWORDS]
    return street_type, core_tokens


def are_streets_compatible(input_street: Any, candidate_street: Any) -> bool:
    norm_a = normalize_street_name(input_street)
    norm_b = normalize_street_name(candidate_street)
    if not norm_a or not norm_b:
        return False
    if norm_a == norm_b:
        return True

    type_a, core_a = split_street_parts(norm_a)
    type_b, core_b = split_street_parts(norm_b)

    if type_a and type_b and type_a != type_b:
        return False

    if not core_a or not core_b:
        return False

    if " ".join(core_a) == " ".join(core_b):
        return True

    hon_tokens_a = [t for t in core_a if t in STREET_HONORIFICS]
    hon_tokens_b = [t for t in core_b if t in STREET_HONORIFICS]
    if hon_tokens_a and hon_tokens_b and " ".join(hon_tokens_a) != " ".join(hon_tokens_b):
        return False

    def strip_hon(tokens: list[str]) -> list[str]:
        filtered = [t for t in tokens if t not in STREET_HONORIFICS]
        return filtered if filtered else tokens

    stripped_a = strip_hon(core_a)
    stripped_b = strip_hon(core_b)

    nums_a = [t.lower() for t in stripped_a if ROMAN_OR_NUMERAL_RE.match(t)]
    nums_b = [t.lower() for t in stripped_b if ROMAN_OR_NUMERAL_RE.match(t)]
    if nums_a != nums_b:
        return False

    if " ".join(stripped_a) == " ".join(stripped_b):
        return True

    shorter, longer = (
        (stripped_a, stripped_b) if len(stripped_a) <= len(stripped_b) else (stripped_b, stripped_a)
    )
    if len(shorter) < 2:
        return False

    longer_set = set(longer)
    if not all(t in longer_set for t in shorter):
        return False

    return (len(shorter) / len(longer)) >= 0.6


def are_cities_compatible(input_city: Any, candidate_city: Any) -> bool:
    def clean(val: Any) -> str:
        if not isinstance(val, str):
            return ""
        s = strip_accents_lower(val)
        parts = s.split(" ")
        if len(parts) > 1:
            last = parts[-1]
            if len(last) == 2 and last.upper() in UF_TO_STATE_NAME:
                s = " ".join(parts[:-1])
        return s

    norm_a = clean(input_city)
    norm_b = clean(candidate_city)
    return bool(norm_a) and norm_a == norm_b


def parse_single_house_number(raw: Any) -> tuple[int, str] | None:
    if not isinstance(raw, (str, int)):
        return None
    text = str(raw).strip().upper()
    if not text:
        return None
    m = re.search(r"(\d+)\s*[-/]?\s*([A-Z])?(?:\s|$)", text)
    if not m:
        return None
    num = int(m.group(1))
    if num <= 0:
        return None
    suffix = m.group(2) or ""
    return num, suffix


def parse_numeric_range(raw: Any) -> tuple[int, int] | None:
    if not isinstance(raw, str):
        return None
    m = re.match(r"^\s*(\d+)[A-Za-z]?\s*(?:-|a|ate|\.\.)\s*(\d+)[A-Za-z]?\s*$", raw, re.IGNORECASE)
    if not m:
        return None
    a = int(m.group(1))
    b = int(m.group(2))
    if a <= 0 or b <= 0:
        return None
    return min(a, b), max(a, b)


def house_number_matches_candidate_string(
    input_num: tuple[int, str],
    candidate_raw: Any,
) -> bool:
    if not isinstance(candidate_raw, (str, int)):
        return False
    parts = [p.strip() for p in re.split(r"[;,/]", str(candidate_raw)) if p.strip()]
    exp_num, exp_suffix = input_num
    for part in parts:
        rng = parse_numeric_range(part)
        if rng:
            if rng[0] <= exp_num <= rng[1]:
                return True
            continue
        parsed = parse_single_house_number(part)
        if not parsed:
            continue
        cand_num, cand_suffix = parsed
        if cand_num != exp_num:
            continue
        if exp_suffix and cand_suffix and exp_suffix != cand_suffix:
            continue
        return True
    return False


def is_valid_coordinate_pair(lat: Any, lng: Any) -> tuple[float, float] | None:
    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return None
    f_lat = float(lat)
    f_lng = float(lng)
    if not (math.isfinite(f_lat) and math.isfinite(f_lng)):
        return None
    if f_lat < -90 or f_lat > 90 or f_lng < -180 or f_lng > 180:
        return None
    if abs(f_lat) < 1e-9 and abs(f_lng) < 1e-9:
        return None
    return f_lat, f_lng


def compute_candidate_locality_score(
    dest: Destination,
    candidate_postals: list[Any],
    candidate_neighborhoods: list[Any],
) -> int:
    score = 0
    input_zip = clean_zip_digits(dest.zip_code)
    if len(input_zip) >= 5:
        best_zip_score = 0
        for raw_postal in candidate_postals:
            if not isinstance(raw_postal, (str, int)):
                continue
            for token in re.split(r"[,;\s]+", str(raw_postal)):
                cand_digits = clean_zip_digits(token)
                if not cand_digits:
                    continue
                if len(input_zip) == 8 and cand_digits == input_zip:
                    best_zip_score = max(best_zip_score, 4)
                elif len(cand_digits) >= 5 and cand_digits[:5] == input_zip[:5]:
                    best_zip_score = max(best_zip_score, 2)
        score += best_zip_score

    norm_input_neigh = strip_accents_lower(dest.neighborhood)
    if len(norm_input_neigh) >= 3:
        for raw_neigh in candidate_neighborhoods:
            if not isinstance(raw_neigh, str):
                continue
            norm_cand = strip_accents_lower(raw_neigh)
            if len(norm_cand) < 3:
                continue
            if (
                norm_cand == norm_input_neigh
                or norm_input_neigh in norm_cand
                or norm_cand in norm_input_neigh
            ):
                score += 1
                break
    return score


# ── Provider Response Evaluators (1:1 Mirror of _shared/shipping.ts) ─────────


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
    returned_zip: str = ""
    locality_score: int = 0

    @property
    def precision_rank(self) -> int:
        if self.precision in ("Point Address", "building"):
            return 2
        if self.precision in ("Address Range", "amenity"):
            return 1
        return 0


def evaluate_tomtom_result(dest: Destination, item: dict[str, Any]) -> GeocodeEvaluation:
    rtype = str(item.get("type") or "unknown")
    address = item.get("address") or {}
    pos = item.get("position") or {}
    returned_addr = str(address.get("freeformAddress") or "")
    returned_zip = str(address.get("extendedPostalCode") or address.get("postalCode") or "")
    raw_lat = pos.get("lat")
    raw_lng = pos.get("lon")

    if rtype in TOMTOM_FALLBACK_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=True,
            reason=f"TomTom precision '{rtype}' lacks house number precision -> fallback to Geoapify",
            lat=raw_lat if isinstance(raw_lat, (int, float)) else None,
            lng=raw_lng if isinstance(raw_lng, (int, float)) else None,
            returned_address=returned_addr,
            returned_zip=returned_zip,
        )

    if rtype not in TOMTOM_ACCEPTED_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=True,
            reason=f"TomTom precision '{rtype}' rejected (not Point Address / Address Range)",
            lat=raw_lat if isinstance(raw_lat, (int, float)) else None,
            lng=raw_lng if isinstance(raw_lng, (int, float)) else None,
            returned_address=returned_addr,
            returned_zip=returned_zip,
        )

    coords = is_valid_coordinate_pair(raw_lat, raw_lng)
    if coords is None:
        return GeocodeEvaluation(False, rtype, True, "Missing coordinates in TomTom result", None, None, returned_addr, returned_zip)

    cand_state = (
        normalize_state_uf(address.get("countrySubdivisionCode"))
        or normalize_state_uf(address.get("countrySubdivision"))
        or normalize_state_uf(address.get("countrySubdivisionName"))
    )
    if not cand_state or cand_state != normalize_state_uf(dest.state):
        return GeocodeEvaluation(False, rtype, True, "State mismatch in TomTom result", coords[0], coords[1], returned_addr, returned_zip)

    raw_mun = address.get("municipality")
    cand_city = raw_mun if isinstance(raw_mun, str) and raw_mun.strip() else address.get("localName")
    if not are_cities_compatible(dest.city, cand_city):
        return GeocodeEvaluation(False, rtype, True, "City/municipality mismatch in TomTom result", coords[0], coords[1], returned_addr, returned_zip)

    if not are_streets_compatible(dest.street, address.get("streetName")):
        return GeocodeEvaluation(False, rtype, True, "Street mismatch in TomTom result", coords[0], coords[1], returned_addr, returned_zip)

    input_num = parse_single_house_number(dest.number)
    if input_num is None:
        return GeocodeEvaluation(False, rtype, True, "Invalid expected house number", coords[0], coords[1], returned_addr, returned_zip)

    loc_score = compute_candidate_locality_score(
        dest,
        [address.get("extendedPostalCode"), address.get("postalCode")],
        [address.get("municipalitySubdivision")],
    )

    if rtype == "Point Address":
        if not house_number_matches_candidate_string(input_num, address.get("streetNumber")):
            return GeocodeEvaluation(False, rtype, True, "House number mismatch in TomTom Point Address", coords[0], coords[1], returned_addr, returned_zip)
        return GeocodeEvaluation(True, rtype, False, "Accepted", coords[0], coords[1], returned_addr, returned_zip, loc_score)

    # Address Range — TomTom v2 exposes addressRanges at item root (keep fallback to address obj for resilience)
    ranges = item.get("addressRanges") or address.get("addressRanges") or {}
    street_num_raw = address.get("streetNumber")
    street_num_range = parse_numeric_range(street_num_raw) if isinstance(street_num_raw, str) else None
    left_range = parse_numeric_range(ranges.get("rangeLeft") if isinstance(ranges, dict) else None)
    right_range = parse_numeric_range(ranges.get("rangeRight") if isinstance(ranges, dict) else None)

    if street_num_raw is not None and str(street_num_raw).strip() != "":
        if street_num_range:
            if input_num[0] < street_num_range[0] or input_num[0] > street_num_range[1]:
                return GeocodeEvaluation(False, rtype, True, "House number out of streetNumber range in TomTom", coords[0], coords[1], returned_addr, returned_zip)
            return GeocodeEvaluation(True, rtype, False, "Accepted", coords[0], coords[1], returned_addr, returned_zip, loc_score)
        if not house_number_matches_candidate_string(input_num, street_num_raw):
            return GeocodeEvaluation(False, rtype, True, "House number mismatch in TomTom Address Range", coords[0], coords[1], returned_addr, returned_zip)
        return GeocodeEvaluation(True, rtype, False, "Accepted", coords[0], coords[1], returned_addr, returned_zip, loc_score)

    in_left = left_range is not None and left_range[0] <= input_num[0] <= left_range[1]
    in_right = right_range is not None and right_range[0] <= input_num[0] <= right_range[1]
    if not (in_left or in_right):
        return GeocodeEvaluation(False, rtype, True, "House number out of TomTom addressRanges", coords[0], coords[1], returned_addr, returned_zip)

    return GeocodeEvaluation(True, rtype, False, "Accepted", coords[0], coords[1], returned_addr, returned_zip, loc_score)


def evaluate_geoapify_result(dest: Destination, item: dict[str, Any]) -> GeocodeEvaluation:
    rtype = str(item.get("result_type") or "unknown")
    returned_addr = str(item.get("formatted") or "")
    returned_zip = str(item.get("postcode") or "")
    raw_lat = item.get("lat")
    raw_lng = item.get("lon")

    if rtype not in GEOAPIFY_ACCEPTED_TYPES:
        return GeocodeEvaluation(
            accepted=False,
            precision=rtype,
            trigger_fallback=False,
            reason=f"Geoapify result_type '{rtype}' rejected (must be building or amenity)",
            lat=raw_lat if isinstance(raw_lat, (int, float)) else None,
            lng=raw_lng if isinstance(raw_lng, (int, float)) else None,
            returned_address=returned_addr,
            returned_zip=returned_zip,
        )

    coords = is_valid_coordinate_pair(raw_lat, raw_lng)
    if coords is None:
        return GeocodeEvaluation(False, rtype, False, "Missing coordinates in Geoapify result", None, None, returned_addr, returned_zip)

    cand_state = normalize_state_uf(item.get("state_code")) or normalize_state_uf(item.get("state"))
    if not cand_state or cand_state != normalize_state_uf(dest.state):
        return GeocodeEvaluation(False, rtype, False, "State mismatch in Geoapify result", coords[0], coords[1], returned_addr, returned_zip)

    cand_city = (
        (item.get("city") if isinstance(item.get("city"), str) and str(item.get("city")).strip() else None)
        or (item.get("town") if isinstance(item.get("town"), str) and str(item.get("town")).strip() else None)
        or (item.get("village") if isinstance(item.get("village"), str) and str(item.get("village")).strip() else None)
        or (item.get("municipality") if isinstance(item.get("municipality"), str) and str(item.get("municipality")).strip() else None)
    )
    if not are_cities_compatible(dest.city, cand_city):
        return GeocodeEvaluation(False, rtype, False, "City/municipality mismatch in Geoapify result", coords[0], coords[1], returned_addr, returned_zip)

    if not are_streets_compatible(dest.street, item.get("street")):
        return GeocodeEvaluation(False, rtype, False, "Street mismatch in Geoapify result", coords[0], coords[1], returned_addr, returned_zip)

    input_num = parse_single_house_number(dest.number)
    if input_num is None or not house_number_matches_candidate_string(input_num, item.get("housenumber")):
        return GeocodeEvaluation(False, rtype, False, "House number mismatch in Geoapify result", coords[0], coords[1], returned_addr, returned_zip)

    loc_score = compute_candidate_locality_score(
        dest,
        [item.get("postcode")],
        [item.get("suburb"), item.get("neighbourhood"), item.get("district")],
    )

    return GeocodeEvaluation(True, rtype, False, "Accepted", coords[0], coords[1], returned_addr, returned_zip, loc_score)


def select_best_geocode_candidate(
    dest: Destination,
    raw_results: list[dict[str, Any]],
    evaluator: Any,
    fallback_note: str,
) -> GeocodeEvaluation:
    best_eval: GeocodeEvaluation | None = None
    first_rejected: GeocodeEvaluation | None = None
    for item in raw_results:
        ev: GeocodeEvaluation = evaluator(dest, item)
        if not ev.accepted:
            if first_rejected is None:
                first_rejected = ev
            continue
        if best_eval is None:
            best_eval = ev
            continue
        if (ev.precision_rank, ev.locality_score) > (best_eval.precision_rank, best_eval.locality_score):
            best_eval = ev
    return best_eval or first_rejected or GeocodeEvaluation(False, "none", True, fallback_note)


# ── Realistic Offline Fixtures (RMBH) ────────────────────────────────────────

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
                "postalCode": "31615-310",
                "freeformAddress": "Rua Padre Pedro Pinto, 1500, Venda Nova, Belo Horizonte - MG, 31615-310",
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
            "postcode": "31615-310",
            "formatted": "Rua Padre Pedro Pinto, 1500 - Venda Nova, Belo Horizonte - MG, 31615-310, Brasil",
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
                "municipalitySubdivision": "São Luiz",
                "municipality": "Belo Horizonte",
                "countrySubdivision": "MG",
                "postalCode": "31275-202",
                "freeformAddress": "Avenida Antônio Abrahão Caram, 1001, São Luiz, Belo Horizonte - MG, 31275-202",
            },
        },
        "geoapify_geocode": {
            "result_type": "amenity",
            "lat": -19.86578,
            "lon": -43.97134,
            "street": "Avenida Antônio Abrahão Caram",
            "housenumber": "1001",
            "suburb": "São Luiz",
            "city": "Belo Horizonte",
            "state_code": "MG",
            "postcode": "31275-202",
            "formatted": "Estádio Governador Magalhães Pinto, Avenida Antônio Abrahão Caram, 1001 - São Luiz, Belo Horizonte - MG, 31275-202, Brasil",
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
                "municipalitySubdivision": "Centro",
                "municipality": "Vespasiano",
                "countrySubdivision": "MG",
                "postalCode": "33200-322",
                "freeformAddress": "Avenida Prefeito Sebastião Fernandes, Centro, Vespasiano - MG, 33200-322",
            },
            "addressRanges": {"rangeLeft": "401-499", "rangeRight": "400-500"},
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
    return select_best_geocode_candidate(dest, results, evaluate_tomtom_result, "No compatible TomTom result")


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
    return select_best_geocode_candidate(dest, results, evaluate_geoapify_result, "No compatible Geoapify result")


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
    # CRITICAL: Geoapify waypoints MUST be lat,lon|lat,lon; explicit parameters match shipping.ts
    params = urllib.parse.urlencode(
        {
            "waypoints": f"{origin_lat},{origin_lng}|{dest_lat},{dest_lng}",
            "mode": "drive",
            "type": "balanced",
            "traffic": "free_flow",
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

        if calculate_shipping_cents(1002, 170) != 170:
            failures.append("Half-up boundary failed at 1002m")
        if calculate_shipping_cents(1003, 170) != 171:
            failures.append("Half-up boundary failed at 1003m")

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

    # TomTom v2 Address Range with addressRanges at item root
    dest_vesp = RMBH_DESTINATIONS[5]
    tt_root_range_ok = evaluate_tomtom_result(dest_vesp, OFFLINE_ROUTE_FIXTURES[6]["tomtom_geocode"])
    if not tt_root_range_ok.accepted:
        failures.append("TomTom Address Range with root-level addressRanges should be accepted")

    tt_out_of_range = evaluate_tomtom_result(
        dest_sb,
        {
            "type": "Address Range",
            "position": {"lat": -19.791, "lon": -43.922},
            "address": {
                "streetName": "Avenida Brasília",
                "municipality": "Santa Luzia",
                "countrySubdivision": "MG",
                "freeformAddress": "Avenida Brasília, Santa Luzia - MG",
            },
            "addressRanges": {"rangeLeft": "100-300", "rangeRight": "101-301"},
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

    # 1:1 parity rules: street type conflict, Roman numeral mismatch, BR-UF prefix
    if are_streets_compatible("Rua Direita", "Avenida Direita"):
        failures.append("Street type conflict (Rua vs Avenida) must be rejected")
    if are_streets_compatible("Rua Dom Pedro II", "Rua Dom Pedro I"):
        failures.append("Roman numeral mismatch (Dom Pedro II vs I) must be rejected")
    if normalize_state_uf("BR-MG") != "MG":
        failures.append("State BR-MG normalization failed")

    # Locality score tie-breaker selects matching CEP/neighborhood among equal-rank candidates
    dest_vn = RMBH_DESTINATIONS[2]
    best_vn = select_best_geocode_candidate(
        dest_vn,
        [
            {
                "result_type": "building",
                "lat": -19.8200,
                "lon": -43.9530,
                "street": "Rua Padre Pedro Pinto",
                "housenumber": "1500",
                "suburb": "Outro",
                "city": "Belo Horizonte",
                "state_code": "MG",
                "postcode": "31570-000",
            },
            {
                "result_type": "building",
                "lat": -19.8142,
                "lon": -43.9630,
                "street": "Rua Padre Pedro Pinto",
                "housenumber": "1500",
                "suburb": "Venda Nova",
                "city": "Belo Horizonte",
                "state_code": "MG",
                "postcode": "31615-310",
            },
        ],
        evaluate_geoapify_result,
        "none",
    )
    if not best_vn.accepted or abs((best_vn.lat or 0) - (-19.8142)) > 1e-6:
        failures.append("Geoapify CEP/bairro locality tie-break failed")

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

    if len(UF_TO_STATE_NAME) != 27 or normalize_state_uf("São Paulo") != "SP" or normalize_state_uf("MG") != "MG":
        failures.append("Brazilian 27-UF normalization failed")

    # Deviation threshold & combined short-route / geocode-warning boundary checks
    if percentage_deviation(10000, 14000) <= MAX_DEVIATION_PCT:
        failures.append("Deviation check failed to detect >25% divergence")

    # 1. Geocode gap alert boundary (> 300m, strictly greater than threshold)
    if is_geocode_gap_warning(None):
        failures.append("Geocode gap None must not trigger warning")
    if is_geocode_gap_warning(299):
        failures.append("Geocode gap 299m must not trigger warning")
    if is_geocode_gap_warning(300):
        failures.append("Geocode gap exact 300m must NOT trigger warning (>300m)")
    if not is_geocode_gap_warning(301):
        failures.append("Geocode gap 301m MUST trigger warning (>300m)")

    # 2. Real São Benedito scenario: 2169m vs 1672m (delta=497m, dev_mean=25.88%, min=1672m)
    sb_iso_ok, sb_iso_short, _ = evaluate_route_tolerance(2169, 1672)
    if not (sb_iso_ok and sb_iso_short):
        failures.append("São Benedito isolated (2169 vs 1672) must pass via short-route rule")

    sb_e2e_ok, sb_e2e_short, _ = evaluate_route_tolerance(
        2169, 1672, diag_gap_m=20, require_geocode_gap_within_limit=True
    )
    if not (sb_e2e_ok and sb_e2e_short):
        failures.append("São Benedito E2E with 20m geocode gap must pass via short-route rule")

    sb_e2e_300_ok, sb_e2e_300_short, _ = evaluate_route_tolerance(
        2169, 1672, diag_gap_m=300, require_geocode_gap_within_limit=True
    )
    if not (sb_e2e_300_ok and sb_e2e_300_short):
        failures.append("São Benedito E2E with exact 300m geocode gap must pass via short-route rule")

    sb_e2e_301_ok, _, _ = evaluate_route_tolerance(
        2169, 1672, diag_gap_m=301, require_geocode_gap_within_limit=True
    )
    if sb_e2e_301_ok:
        failures.append("São Benedito E2E with 301m geocode gap must NOT bypass via short-route rule")

    sb_e2e_none_ok, _, _ = evaluate_route_tolerance(
        2169, 1672, diag_gap_m=None, require_geocode_gap_within_limit=True
    )
    if sb_e2e_none_ok:
        failures.append("São Benedito E2E with missing geocode gap must NOT bypass via short-route rule")

    # 3. Absolute delta boundary on short routes (<= 600m passes, 601m fails)
    for d_min in (1500, 2000):
        ok_600, used_600, _ = evaluate_route_tolerance(d_min, d_min + 600)
        if not (ok_600 and used_600):
            failures.append(f"Short route ({d_min}, {d_min + 600}) with delta=600m must pass")
        ok_601, _, _ = evaluate_route_tolerance(d_min, d_min + 601)
        if ok_601:
            failures.append(f"Short route ({d_min}, {d_min + 601}) with delta=601m must fail")

    # 4. Short-route distance threshold boundary (< 3000m passes, == 3000m does not qualify)
    ok_2999, used_2999, _ = evaluate_route_tolerance(2999, 3599, max_deviation_pct=15.0)
    if not (ok_2999 and used_2999):
        failures.append("Boundary min=2999m (<3000m), delta=600m must trigger short-route rule")
    ok_3000, _, _ = evaluate_route_tolerance(3000, 3600, max_deviation_pct=15.0)
    if ok_3000:
        failures.append("Boundary min=3000m (not <3000m), dev=18.18%>15% must NOT pass short-route rule")

    # Exact transition at 25.0% for delta=600m: (2100, 2700) = 25.00% vs (2099, 2699) = 25.01% vs (2099, 2700) delta=601m
    ok_2100, used_2100, _ = evaluate_route_tolerance(2100, 2700)
    if not ok_2100 or used_2100:
        failures.append("Exact 25.00% (2100 vs 2700) should pass by percentage without needing short-route rule")
    ok_2099, used_2099, _ = evaluate_route_tolerance(2099, 2699)
    if not (ok_2099 and used_2099):
        failures.append("(2099 vs 2699) with delta=600m must pass via short-route rule")
    ok_2099_601, _, _ = evaluate_route_tolerance(2099, 2700)
    if ok_2099_601:
        failures.append("(2099 vs 2700) with delta=601m and dev>25% must fail")

    # 5. Long-route exact percentage tolerance boundary (<= 25.0% passes, > 25.0% fails)
    ok_pct_exact, used_pct_exact, _ = evaluate_route_tolerance(7000, 9000)  # diff=2000, mean=8000 -> 25.00%
    if not ok_pct_exact or used_pct_exact:
        failures.append("Exact 25.00% on long route (7000 vs 9000) must pass percentage check")
    ok_pct_over, _, _ = evaluate_route_tolerance(7000, 9001)  # 25.0109% > 25.0%
    if ok_pct_over:
        failures.append("Above 25.0% on long route (7000 vs 9001) must fail")
    ok_10k_pass, used_10k_pass, _ = evaluate_route_tolerance(10000, 12857)  # 24.9989%
    if not ok_10k_pass or used_10k_pass:
        failures.append("Long route (10000 vs 12857, 24.9989%) must pass percentage check")
    ok_10k_fail, _, _ = evaluate_route_tolerance(10000, 12858)  # 25.0066%
    if ok_10k_fail:
        failures.append("Long route (10000 vs 12858, 25.0066%) must fail percentage check")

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
    print(
        f"Tariff: R$ {price_per_km_cents / 100:.2f}/km | Formula: (meters * {price_per_km_cents} + 500) // 1000 | "
        f"Tolerance: <= {args.tolerance:.1f}% OR (min < {SHORT_ROUTE_THRESHOLD_METERS}m AND delta <= {SHORT_ROUTE_MAX_ABS_DIFF_METERS}m) | "
        f"Geocode warn: > {GEOCODE_GAP_WARNING_METERS}m"
    )
    if not args.live:
        print("NOTE: Offline mode uses local realistic fixtures and does NOT claim live API verification.")
    print("=" * 88)

    self_test_failures = run_tariff_and_precision_self_tests(price_per_km_cents)
    if self_test_failures:
        print("\n[FAIL] Tariff / Precision Self-Tests:")
        for msg in self_test_failures:
            print(f"  - {msg}")
        return 1
    print("\n[PASS] Tariff math (8 mandatory examples + boundaries), precision/rejection & combined tolerance boundaries verified.")

    tomtom_key = ""
    geoapify_key = ""
    if args.live:
        tomtom_key = os.environ.get("TOMTOM_API_KEY", "").strip()
        geoapify_key = os.environ.get("GEOAPIFY_API_KEY", "").strip()
        if not tomtom_key or not geoapify_key:
            print("[ERROR] --live requires TOMTOM_API_KEY and GEOAPIFY_API_KEY environment variables.", file=sys.stderr)
            return 2

    route_failures: list[str] = []
    geocode_warnings: list[str] = []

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
        print(
            f"  TomTom   geocode : accepted={tt.accepted} | precision={tt.precision} | "
            f"zip={tt.returned_zip or 'N/A'} | loc_score={tt.locality_score} | "
            f"coords=({tt.lat}, {tt.lng}) | addr={tt.returned_address}"
        )
        if not tt.accepted:
            print(f"                     note={tt.reason}")
        print(
            f"  Geoapify geocode : accepted={geo.accepted} | precision={geo.precision} | "
            f"zip={geo.returned_zip or 'N/A'} | loc_score={geo.locality_score} | "
            f"coords=({geo.lat}, {geo.lng}) | addr={geo.returned_address}"
        )
        if not geo.accepted:
            print(f"                     note={geo.reason}")
        print(f"  Diagnostic point gap (haversine, NOT billed): {diag_gap_m} m" if diag_gap_m is not None else "  Diagnostic point gap: N/A")
        if is_geocode_gap_warning(diag_gap_m):
            warn_msg = f"Dest #{dest.index} ({dest.label}): geocode point divergence {diag_gap_m} m > {GEOCODE_GAP_WARNING_METERS} m"
            geocode_warnings.append(warn_msg)
            print(f"  [WARN] Geocode divergence alert: {diag_gap_m} m > {GEOCODE_GAP_WARNING_METERS} m")

        tt_e2e = row["tt_e2e_meters"]
        geo_e2e = row["geo_e2e_meters"]
        tt_iso = row["tt_iso_meters"]
        geo_iso = row["geo_iso_meters"]

        if tt_e2e is not None and geo_e2e is not None:
            e2e_mean_dev = percentage_deviation(tt_e2e, geo_e2e)
            e2e_min_dev = strict_min_deviation(tt_e2e, geo_e2e)
            tt_e2e_cents = calculate_shipping_cents(tt_e2e, price_per_km_cents)
            geo_e2e_cents = calculate_shipping_cents(geo_e2e, price_per_km_cents)
            e2e_delta_m = abs(tt_e2e - geo_e2e)
            e2e_delta_cost = format_brl(abs(tt_e2e_cents - geo_e2e_cents))
            e2e_ok, e2e_short, e2e_reason = evaluate_route_tolerance(
                tt_e2e,
                geo_e2e,
                max_deviation_pct=args.tolerance,
                diag_gap_m=diag_gap_m,
                require_geocode_gap_within_limit=True,
            )
            e2e_tag = " [short-route rule]" if e2e_short else ""
            print(
                f"  End-to-End route : TomTom={tt_e2e} m ({format_brl(tt_e2e_cents)}) | Geoapify={geo_e2e} m ({format_brl(geo_e2e_cents)}) | "
                f"delta={e2e_delta_m} m ({e2e_delta_cost}) | dev_mean={e2e_mean_dev:.2f}% | dev_min={e2e_min_dev:.2f}%{e2e_tag}"
            )
            if not e2e_ok:
                route_failures.append(f"Dest #{dest.index} end-to-end failed: {e2e_reason}")
        else:
            print(f"  End-to-End route : incomplete (TomTom={tt_e2e}, Geoapify={geo_e2e})")
            route_failures.append(f"Dest #{dest.index} missing end-to-end route")

        if tt_iso is not None and geo_iso is not None:
            iso_mean_dev = percentage_deviation(tt_iso, geo_iso)
            iso_min_dev = strict_min_deviation(tt_iso, geo_iso)
            tt_iso_cents = calculate_shipping_cents(tt_iso, price_per_km_cents)
            geo_iso_cents = calculate_shipping_cents(geo_iso, price_per_km_cents)
            iso_delta_m = abs(tt_iso - geo_iso)
            iso_delta_cost = format_brl(abs(tt_iso_cents - geo_iso_cents))
            iso_ok, iso_short, iso_reason = evaluate_route_tolerance(
                tt_iso,
                geo_iso,
                max_deviation_pct=args.tolerance,
                require_geocode_gap_within_limit=False,
            )
            iso_tag = " [short-route rule]" if iso_short else ""
            print(
                f"  Isolated routing : [{row['iso_ref_source']}] TomTom={tt_iso} m ({format_brl(tt_iso_cents)}) | "
                f"Geoapify={geo_iso} m ({format_brl(geo_iso_cents)}) | delta={iso_delta_m} m ({iso_delta_cost}) | "
                f"dev_mean={iso_mean_dev:.2f}% | dev_min={iso_min_dev:.2f}%{iso_tag}"
            )
            if not iso_ok:
                route_failures.append(f"Dest #{dest.index} isolated routing failed: {iso_reason}")
        else:
            print(f"  Isolated routing : incomplete (TomTom={tt_iso}, Geoapify={geo_iso})")
            route_failures.append(f"Dest #{dest.index} missing isolated route")

        if not (tt.accepted or geo.accepted):
            route_failures.append(f"Dest #{dest.index} neither provider accepted geocode")

    print("\n" + "=" * 88)
    if geocode_warnings:
        print(f"[WARN] {len(geocode_warnings)} geocode divergence alert(s) (> {GEOCODE_GAP_WARNING_METERS}m):")
        for w in geocode_warnings:
            print(f"  - {w}")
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
