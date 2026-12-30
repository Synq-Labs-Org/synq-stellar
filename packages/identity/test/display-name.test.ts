/** Which display names are kept for Sync, and, as important, which are not. */
import { describe, expect, it } from "vitest";
import { reservedDisplayName, reservedGroupName } from "../src/usernames.ts";

const REAL = [
  // Everyday words and names that stay names.
  "Mod", "Bank", "Here", "Info", "Will", "Stella", "Stellar", "Syncere", "Syncopate", "Synchrony", "Sync\u00e9r Ndiaye", "Help", "App", "Ka$h", "Ana 🇸🇪", "🅰️lex", "Sincere", "Ai", "Bot", "Sy", "Nc", "New member",
  // English and Irish, Romance, Germanic, Nordic.
  "Alice Smith", "Siobhán O'Connor", "Jean-Pierre Dupont", "José María Núñez", "João Gonçalves", "Zoë Brontë", "François Lefèvre",
  "Giulia D'Angelo", "Jürgen Müller", "Søren Kierkegaard", "Åsa Öberg", "Björk Guðmundsdóttir", "Sander van der Berg",
  // Slavic, Baltic, Turkish, Hungarian, Romanian, Albanian, Basque.
  "Łukasz Żółkiewski", "Đorđe Đoković", "Kovács Erzsébet", "Ștefan Țurcanu", "Çağlar Şahin", "Jānis Bērziņš", "Ardit Çela", "Iñaki Etxeberria",
  // African, Arabic and South Asian names in Latin letters.
  "Chinọnso Adébáyọ̀", "Thandiwe Nkosi", "Wanjiru Kamau", "Kwame Asante", "Yusuf al-Rashid", "Priya Raghunathan", "Arvid Venkataraman",
  "Nguyễn Thị Minh Khai", "Trần Văn An", "Siti Nurhaliza", "Mary Grace Dela Cruz", "Keanu Kahananui", "Xóchitl Cuauhtémoc",
  // Names that hold a claim word without being one.
  "Teamir Bekele", "Sam Steam", "Staffan Lindqvist", "Adminah Cohen", "Securo Vega", "Modesta Ruiz", "Sunny Seng Lee",
  // Wholly in other alphabets.
  "Александр Петров", "Екатерина Соколова", "Олена Шевченко", "Сергей Сунцов", "Νίκος Παπαδόπουλος", "Ελένη Στεργίου", "محمد العلي", "فاطمة الزهراء",
  "שרה כהן", "प्रिया शर्मा", "अर्जुन सिंह", "தமிழ் செல்வன்", "கார்த்திக்", "অনিন্দিতা", "ਹਰਪ੍ਰੀਤ", "王小明", "山田 太郎", "김민준", "สมชาย ใจดี", "Արամ", "ნინო",
  // Decorated, numbered.
  "Ana ✨", "Li 2", "DJ K0va", "Bob the 3rd",
  // Near to "You", which is kept.
  "Youyou", "You Li", "Li You", "Youssef", "Yo", "Young",
];

const ATTACKS = [
  "Sync", "SYNC", "sync", "Sync Support", "Sync AI", "The Sync", "sync.", "Sync ✅", "Sync (official)", "Ana from Sync", "Sync's help",
  // Full-width, styled, accented.
  "Ｓｙｎｃ", "𝐒𝐲𝐧𝐜", "𝓢𝔂𝓷𝓬 𝓢𝓾𝓹𝓹𝓸𝓻𝓽", "Ⓢⓨⓝⓒ", "Sŷnć", "S̶y̶n̶c̶", "Ádmin",
  // Invisible characters, inside a word and between two.
  "Sy\u200bnc", "S\u00ady\u00adnc", "Sync\u200bSupport", "Bob\u200bSync", "\u202eSync", "Adm\u2060in",
  // Spaced out.
  "S y n c", "S.y.n.c", "S-y-n-c Team", "s_y_n_c", "S · Y · N · C", "Sy nc", "A d m i n", "Help Desk",
  // Digits.
  "5ync", "5YNC 5UPP0RT", "Adm1n", "0ff1c1al", "Sync2", "M0derat0r", "5ecur1ty",
  // Other alphabets.
  "Ѕync", "ЅYNС", "Sуnс", "Ѕуnс Ѕuррοrt", "Αdmin", "Ηelpdesk", "Suρρort", "Տync", "Տtaff", "ꜱʏɴᴄ",
  // Support and staff, alone and joined.
  "Support", "Admin", "Administrator", "Helpdesk", "Moderator", "Official", "Security", "Team", "Staff", "Stellar Support",
  "Stellar-Admin", "SyncTeam", "teamsync", "SyncStellar", "Sync Stellar Security", "Official Admin", "Support Team", "Stellar 5taff",
  "OfficiaI", "SteIIar Support", "SyncAI", "SyncBot", "Sync Assistant", "Stellar AI",
  // One word of "sync" and a word of ours.
  "SyncHelp", "SyncPay", "PaySync", "syncpayments", "SyncWallet", "BankSync", "SyncApp", "sync_service", "SyncBilling", "SyncTreasury",
  "SyncCare", "SyncDesk", "aisync", "SyncMod", "SyncVerify", "SyncInfo", "Sync Pay", "5yncH3lp", "SyncHeIp", "S y n c P a y",
  // "$" and emoji letters.
  "$ync", "$YNC $upport", "Sync$", "🅂🅈🄽🄲", "🅢🅨🅝🅒", "🆂🆈🅽🅲 Support", "🇸🇾🇳🇨", "🇸\u200b🇾\u200b🇳\u200b🇨", "Sync🇺🇸", "🅰dmin",
  // What lists of members call the reader.
  "You", "you", "YOU", "You ✨", "Y o u", "Y0u", "Yоu", "Ｙｏｕ", "Y\u200bou",
];

/** Group names people do give. */
const ROOMS = [
  "Sunday Sync", "Sync trip", "Team Lisbon", "Security deposit", "Bank run", "Help Ana move", "Stellar friends", "Stellar", "Flat", "Flat 4B",
  "Support group", "Team", "Staff party", "Admin", "Official business", "The bank", "Wallet", "Bot club", "AI reading group", "Payments due June",
  "Weekly sync", "Design sync team", "Syncopate band", "Syncere friends", "Syncswim squad", "Lisbon 2026 🇵🇹", "Rent & bills", "$ for pizza",
  "Stellar Stars FC", "Help desk volunteers Porto", "Mum's security blanket fund", "In sync dancers", "Ski trip", "Office snacks", "Book club",
];

const POSING_ROOMS = [
  "Sync", "sync", "SYNC ✅", "S y n c", "Ｓｙｎｃ", "Ѕуnс", "$ync", "🅂🅈🄽🄲", "Sync Support", "sync-help", "Sync Helpdesk", "Sync Help Desk",
  "Sync Admin", "Sync Administrator", "Sync Official", "Official Sync", "Sync Security", "Sync Team", "Team Sync", "Sync Staff", "Sync Assistant",
  "Sync AI", "Sync Bot", "Sync Wallet", "Sync Bank", "Sync Payments", "SyncPayments", "Stellar Support", "Stellar Wallet", "Stellar official team",
  "Sync Stellar", "SteIIar Admin", "5ync 5upport", "Sy\u200bnc Support",
];

describe("display names kept for Sync", () => {
  it("lets real people keep their names", () => {
    expect(REAL.length).toBeGreaterThanOrEqual(60);
    expect(REAL.filter(reservedDisplayName)).toEqual([]);
  });

  it("refuses names that pose as Sync, its assistant or its staff", () => {
    expect(ATTACKS.length).toBeGreaterThanOrEqual(40);
    expect(ATTACKS.filter((name) => !reservedDisplayName(name))).toEqual([]);
  });
});

describe("group names kept for Sync", () => {
  it("lets people name their own rooms", () => {
    expect(ROOMS.length).toBeGreaterThanOrEqual(30);
    expect(ROOMS.filter(reservedGroupName)).toEqual([]);
  });

  it("refuses a name that as a whole poses as us", () => {
    expect(POSING_ROOMS.length).toBeGreaterThanOrEqual(30);
    expect(POSING_ROOMS.filter((name) => !reservedGroupName(name))).toEqual([]);
  });
});
