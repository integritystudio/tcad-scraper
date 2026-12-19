/**
 * Canonical spellings for TCAD's free-text property `city` field.
 *
 * Of 399 distinct city values in city_stats (2026-12-19), most are variants of
 * ~30 real places. Two layers fold them together:
 *
 * 1. `normalizeCityKey`: case and whitespace ("Austin", "AUSTIN ", "BEE  CAVE").
 * 2. `CITY_MISSPELLINGS`: misspellings, abbreviations and stray punctuation,
 *    keyed by the normalized form.
 *
 * 3. `COMBINED_CITIES`: values naming several cities ("LAKEWAY/BEE CAVE").
 *    These are business personal property accounts with no street address
 *    ("VARIOUS LOCATIONS"), taxed across every city listed, so each belongs
 *    to all of them.
 *
 * Deliberately unmapped, because they name no city or are ambiguous:
 * districts ("PFLUGERVILLE ISD",
 * "TCESD 3", "*CITY OF AUSTIN"), ZIP codes and numbers, prefixed values
 * ("A AUSTIN", "106 AUSTIN"), and CEDAR (Cedar Park or Cedar Creek), MAN
 * (Manor or Manchaca), COPELAND, WESTLAKE, WEST LAKE, LAKEWOOD, AISTOM.
 */

/** Trim, upper-case and collapse internal whitespace. Empty for blank. */
export function normalizeCityKey(city: string | null | undefined): string {
	return (city ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

const VARIANTS: Record<string, string[]> = {
	AUSTIN: [
		"`AUSTIN",
		"AAUSTIN",
		"AISTIN",
		"ASUSTIN",
		"ASUTIN",
		"AUASTIN",
		"AUATIN",
		"AUDTIN",
		"AUISTIN",
		"AUSIN",
		"AUSINT",
		"AUSITN",
		"AUST",
		"AUSTI",
		"AUSTI N",
		"AUSTIIN",
		"AUSTIN'",
		"AUSTIN,",
		"AUSTIN`",
		"AUSTIN T",
		"AUSTIN TX",
		"AUSTINT",
		"AUSTION",
		"AUSTN",
		"AUSTNI",
		"AUSTON",
		"AUSTUN",
		"AUTIN",
		"AUTSN",
		"AYSTIN",
		"SAUSTIN",
		"USTIN",
	],
	BEE_CAVE: ["BEE CAVES", "BEECAVE"],
	BRIARCLIFF: ["BRAIRCLIFF"],
	BUDA: ["BUDY"],
	CEDAR_CREEK: ["CEDAR CREED"],
	CEDAR_PARK: [
		"CEADR APRK",
		"CEDAR APRK",
		"CEDAR PART",
		"CEDAR PRAK",
		"CEDAR PRK",
		"CEDER PARK",
		"CEDR PARK",
		"DEDAR PARK",
	],
	CREEDMOOR: ["CREEDMORE"],
	DEL_VALLE: [
		"DAL VALLE",
		"DALE VALLE",
		"DEL VALLE'",
		"DEL VALLE TX",
		"DEL VALLEY",
		"DEL VALLLE",
		"DEL VELLE",
		"DEL VLLE",
		"DELL VALLE",
		"DELVALLE",
	],
	DRIPPING_SPRINGS: [
		"DRIPING SPRINGS",
		"DRIPPING SPGS",
		"DRIPPING SRPINGS",
		"DRIPPINGS SPGS",
		"DRIPPINGS SPRINGS",
		"DRIPPIPN SPGS",
		"DRIPPNG SPRINGS",
		"DRIPPPING SPGS",
	],
	ELGIN: ["ELIGIN"],
	LAGO_VISTA: [
		"LADO VISTA",
		"LAGE VISTA",
		"LAGO V ISTA",
		"LAGO VIST",
		"LAOG VISTA",
		"LLAGO VISTA",
	],
	LAKEWAY: ["LAKE WAY"],
	LEANDER: [
		"LAEANDER",
		"LAENDER",
		"LEADER",
		"LEANADER",
		"LEANDER R",
		"LENADER",
	],
	MANCHACA: ["MANCHANCA"],
	MANOR: ["MANO", "MANORI", "MANOT", "MONAR"],
	MUSTANG_RIDGE: ["MUSTANGE RIDGE"],
	PFLUGERVILLE: [
		"FLUGERVILLE",
		"PELUGERVILLE",
		"PFLERVILLE",
		"PFLGERVILLE",
		"PFLGUERVILLE",
		"PFLIGERVILLE",
		"PFLLUGERVILLE",
		"PFLUBERVILLE",
		"PFLUERVILLE",
		"PFLUFERVILLE",
		"PFLUGERVIILE",
		"PFLUGERVILE",
		"PFLUGERVILELE",
		"PFLUGERVILL",
		"PFLUGERVILLER",
		"PFLUGERVILLLE",
		"PFLUGERVLLE",
		"PFLUGERVILLE TX",
		"PFLUGEVILLE",
		"PFLUGHERVILLE",
		"PFLUGREVILLE",
		"PFLUGRTVILLE",
		"PFLUGRVILLE",
		"PFLUGVERILLE",
		"PFLUGVILLE",
		"PFLUIGERVILLE",
		"PFLUNGERVILLE",
		"PFLURGERVILLE",
		"PFUGERVILLE",
		"PFULGERVILLE",
		"PGLUGERVILLE",
		"PHLUGERVILLE",
		"PLFUGERVILLE",
		"PLUGERVILLE",
	],
	POINT_VENTURE: ["POINT VENTUR", "POINTE VENTURE", "PROINT VENTURE"],
	ROLLINGWOOD: ["ROLLONGWOOD"],
	ROUND_MOUNTAIN: ["ROUND MTN"],
	ROUND_ROCK: ["ROND ROCK", "ROUNG ROCK"],
	SPICEWOOD: [
		"SPCIEWOOD",
		"SPEICEWOOD",
		"SPICE WOOD",
		"SPICEWOOD M",
		"SPICWOOD",
		"SPIVEWOOD",
		"SPOICEWOOD",
	],
	THE_HILLS: ["THE HILS", "THEL HILLS"],
	VOLENTE: ["VOLANTE"],
	WEST_LAKE_HILLS: [
		"EST LAKE HILLS",
		"W LAKE HILLS",
		"WEST LAKE HILLES",
		"WEST LAKE HLLS",
		"WEST LAKE HLS",
		"WEST LALKE HILLS",
		"WESTLAKE HILLS",
	],
};

/** Normalized misspelling -> canonical city name. */
export const CITY_MISSPELLINGS: ReadonlyMap<string, string> = new Map(
	Object.entries(VARIANTS).flatMap(([key, variants]) =>
		variants.map((v) => [v, key.replaceAll("_", " ")] as const),
	),
);

/**
 * Normalized combined value -> the canonical cities it names. Abbreviations
 * and misspellings inside them are resolved here ("SUNSE VY", "DRIP SPR",
 * "RND MT", "CREED", "WEBB", "KYL", "JONESOWN", "MENCHACA"). OAK HILL, an
 * Austin neighborhood rather than a city, is dropped; "AUSTIN & MISC" and
 * the "UNDER $500 CITIES" accounts name only Austin among their cities.
 */
export const COMBINED_CITIES: ReadonlyMap<string, readonly string[]> = new Map(
	Object.entries({
		"AUSTIN & CITIES UNDER $500": ["AUSTIN"],
		"AUSTIN & MISC": ["AUSTIN"],
		"AUSTIN & UNDER $500 CITIES": ["AUSTIN"],
		"AUSTIN CITY, AUSTIN CC": ["AUSTIN"],
		"AUSTIN-MANCHACA-SUNSE VY": ["AUSTIN", "MANCHACA", "SUNSET VALLEY"],
		"AUSTIN-SUNSET VALLEY-MANOR": ["AUSTIN", "SUNSET VALLEY", "MANOR"],
		"AUSTIN/MANCHACA": ["AUSTIN", "MANCHACA"],
		"AUSTIN/MENCHACA/SUNSET VALLEY": ["AUSTIN", "MANCHACA", "SUNSET VALLEY"],
		"AUSTIN/OAK HILL/MANCHACA": ["AUSTIN", "MANCHACA"],
		"AUSTIN/SUNSET VALLEY": ["AUSTIN", "SUNSET VALLEY"],
		"AUSTIN/SUNSET VY/MANCHACA/OAK": ["AUSTIN", "SUNSET VALLEY", "MANCHACA"],
		"BEE CAVE/BRIARCLIFF": ["BEE CAVE", "BRIARCLIFF"],
		"BEE CAVE/DRIP SPR/RND MT/BRIAR": [
			"BEE CAVE",
			"DRIPPING SPRINGS",
			"ROUND MOUNTAIN",
			"BRIARCLIFF",
		],
		"BEE CAVE/DRIPPING SPRINGS": ["BEE CAVE", "DRIPPING SPRINGS"],
		"BEE CAVE/LAKEWAY": ["BEE CAVE", "LAKEWAY"],
		"BEE CAVE/SPICEWOOD": ["BEE CAVE", "SPICEWOOD"],
		"CEDAR PARK /LEANDER/JONESTOWN": ["CEDAR PARK", "LEANDER", "JONESTOWN"],
		"CEDAR PARK/JONESTOWN/LEANDER": ["CEDAR PARK", "JONESTOWN", "LEANDER"],
		"CEDAR PARK/LEANDER": ["CEDAR PARK", "LEANDER"],
		"COUPLAND/PFLUGERVILLE": ["COUPLAND", "PFLUGERVILLE"],
		"DEL VALLE/BUDA/CREED/WEBB/KYL": [
			"DEL VALLE",
			"BUDA",
			"CREEDMOOR",
			"WEBBERVILLE",
			"KYLE",
		],
		"DEL VALLE/BUDA/CREEDMOOR": ["DEL VALLE", "BUDA", "CREEDMOOR"],
		"DEL VALLE/BUDA/CREEDMOOR/WEBBE": [
			"DEL VALLE",
			"BUDA",
			"CREEDMOOR",
			"WEBBERVILLE",
		],
		"DEL VALLE/CREEDMOOR": ["DEL VALLE", "CREEDMOOR"],
		"JONESTOWN/CEDAR PK/LEANDER": ["JONESTOWN", "CEDAR PARK", "LEANDER"],
		"JONESTOWN/LEANDER/VOLENTE": ["JONESTOWN", "LEANDER", "VOLENTE"],
		"JONESTOWN/MARBLE FALLS": ["JONESTOWN", "MARBLE FALLS"],
		"JONESTOWN/VOLENTE": ["JONESTOWN", "VOLENTE"],
		"LAGO VISTA/JONESOWN": ["LAGO VISTA", "JONESTOWN"],
		"LAGO VISTA/POINT VENTURE": ["LAGO VISTA", "POINT VENTURE"],
		"LAKEWAY/BEE CAVE": ["LAKEWAY", "BEE CAVE"],
		"LAKEWAY/BRIARCLIFF": ["LAKEWAY", "BRIARCLIFF"],
		"LAKEWAY/SPICEWOOD": ["LAKEWAY", "SPICEWOOD"],
		"LAKEWAY/SPICEWOOD/BEE CAVE": ["LAKEWAY", "SPICEWOOD", "BEE CAVE"],
		"LAKEWAY/THE HILLS": ["LAKEWAY", "THE HILLS"],
		"LEANDER / VOLENTE": ["LEANDER", "VOLENTE"],
		"LEANDER/ROUND ROCK": ["LEANDER", "ROUND ROCK"],
		"PFLUGERVILLE/COUPLAND/HUTTO": ["PFLUGERVILLE", "COUPLAND", "HUTTO"],
		"SPICEWOOD/BRIARCLIFF": ["SPICEWOOD", "BRIARCLIFF"],
		"WEST LAKE HILLS / ROLLINGWOOD": ["WEST LAKE HILLS", "ROLLINGWOOD"],
		"WEST LAKE HILLS/ROLLINGWOOD": ["WEST LAKE HILLS", "ROLLINGWOOD"],
	}),
);

/** The canonical name for a raw city value, or "" for a blank one. */
export function canonicalCity(city: string | null | undefined): string {
	const key = normalizeCityKey(city);
	return CITY_MISSPELLINGS.get(key) ?? key;
}

/**
 * Every canonical city a raw value belongs to: several for a combined value,
 * one otherwise, none for a blank.
 */
export function citiesOf(city: string | null | undefined): readonly string[] {
	const key = normalizeCityKey(city);
	const combined = COMBINED_CITIES.get(key);
	if (combined) return combined;
	const canonical = CITY_MISSPELLINGS.get(key) ?? key;
	return canonical ? [canonical] : [];
}
