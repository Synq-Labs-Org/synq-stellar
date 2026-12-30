/**
 * What people say when they want out, ask to send again, or are in distress. A line is a piece of a pattern over the
 * plain form of a message (lower case, no accents on Latin letters, no apostrophes, punctuation as one space). It is met
 * only as whole words; `$` asks for the end of the message.
 *
 * NOT CHECKED BY A NATIVE SPEAKER: es, pt, fr, hi, ta, ar, id. A match only chooses what is shown, so a false alarm costs
 * an extra line; a miss is what matters.
 */
export const LANGUAGES = ["en", "es", "pt", "fr", "hi", "ta", "ar", "id"] as const;
export type Language = (typeof LANGUAGES)[number];
type Lists = Readonly<Record<Language, readonly string[]>>;

const MY = "(?:my|our|the) (?:own )?(?:money|share|shares|funds|cash|part|deposit|usdc|xlm)";

export const LEAVE: Lists = {
  en: [
    "i want (?:to get |to be )?out(?: of (?:this|the) (?:group|pool|fund|thing))?$", "i want out of (?:this|the) (?:group|pool|fund)", "i wanna (?:get )?out$",
    "(?:let|get|take) me out(?: of (?:this|the) (?:group|pool|fund))?$", "how (?:do|can) (?:i|we) (?:get out|leave|exit|quit)(?: (?:this|the) (?:group|pool|fund))?$",
    "(?:i want|i wish|i need|id like|i would like|i am going|im going) to (?:leave|exit|quit)(?: (?:this|the) (?:group|pool|fund))?$",
    "(?:leave|exit|quit) (?:this|the) (?:group|pool|fund)", "can i (?:leave|exit|quit)(?: now)?$",
    `(?:withdraw|redeem|take out|pull out|get out|get back|cash out) (?:all )?${MY}`, `(?:get|take|pull|have) ${MY} (?:out|back)`,
    "i want (?:all )?(?:my money|my share|my funds)", "(?:give|send) me my (?:money|share|funds)(?: back)?", "cash (?:me )?out$", "i want to (?:withdraw|cash out|redeem)$",
    `how (?:do|can) (?:i|we) (?:withdraw|cash out|redeem)(?: ${MY})?$`, "im out$", "i am out$", "count me out$",
  ],
  es: [
    "quiero (?:salir|salirme|irme)(?: (?:de|del) (?:este |el )?grupo)?$", "(?:salir|salirme) del grupo", "como (?:salgo|me salgo|me voy)",
    "quiero (?:mi|sacar mi|retirar mi|recuperar mi) (?:dinero|plata|parte)", "(?:sacar|retirar|recuperar) (?:mi|el) (?:dinero|parte)", "sacame de aqui", "quiero retirar$",
  ],
  pt: [
    "quero sair(?: (?:do|deste) grupo)?$", "sair do grupo", "como (?:saio|eu saio|posso sair)", "quero (?:o )?meu (?:dinheiro|valor)",
    "(?:tirar|sacar|retirar|resgatar|recuperar) (?:o )?(?:meu|minha) (?:dinheiro|parte)", "me tira daqui", "quero sacar$",
  ],
  fr: [
    "je veux (?:partir|sortir|quitter)(?: (?:le|ce) groupe)?$", "quitter (?:le|ce) groupe", "comment (?:sortir|quitter|je pars|partir)",
    "je veux (?:mon argent|ma part|recuperer|retirer)", "(?:recuperer|retirer) (?:mon argent|ma part)", "sortez moi de la",
  ],
  hi: [
    "मुझे (?:बाहर निकलना|निकलना|ग्रुप छोड़ना) है", "(?:ग्रुप|समूह) (?:छोड़ना|छोड़ दूं|से बाहर)", "मेरा पैसा (?:निकालना|वापस|निकालो|चाहिए)", "मेरे पैसे (?:निकालना|निकालो|वापस|चाहिए)",
    "(?:mujhe|muje) (?:bahar )?(?:nikalna|niklna) hai", "group (?:chhodna|chodna|chhod|chod)", "(?:mera|mere|apna|apne) (?:paisa|paise) (?:nikalna|nikalo|wapas|vapas|chahiye)",
    "paise (?:wapas|vapas) (?:do|chahiye|karo)",
  ],
  ta: [
    "(?:நான் )?(?:வெளியேற|விலக) (?:வேண்டும்|விரும்புகிறேன்)", "குழுவை விட்டு (?:வெளியேற|விலக)", "என் பணத்தை (?:எடுக்க|திருப்பி|கொடு)", "என் பணம் (?:வேண்டும்|திரும்ப)",
    "(?:naan )?(?:veliyera|vilaga) (?:venum|vendum)", "group (?:vittu|vitu) (?:poganum|veliya)", "en (?:panam|panatha|panathai|kaasu) (?:venum|vendum|edukkanum|thirupi|kudu)",
  ],
  ar: [
    "(?:اريد|عايز|ابغى) (?:ان )?(?:الخروج|اخرج|المغادره|اغادر)", "كيف (?:اخرج|اغادر)", "(?:مغادره|اغادر) المجموعه", "(?:اريد|عايز|ابغى) (?:ان )?(?:سحب |استرداد |اسحب |استرد )?(?:مالي|اموالي|فلوسي|حصتي)",
    "(?:سحب|استرداد) (?:مالي|اموالي|فلوسي|حصتي)",
  ],
  id: [
    "(?:saya|aku) (?:mau|ingin) keluar(?: dari (?:grup|kelompok)(?: ini)?)?$", "keluar dari (?:grup|kelompok)", "(?:bagaimana|gimana) (?:cara )?keluar",
    "(?:tarik|ambil|minta) (?:uang|duit|dana|bagian) (?:saya|aku|ku)", "(?:uang|duit|dana)(?:ku| saya| aku) (?:kembali|balik)",
  ],
};

export const SEND_AGAIN: Lists = {
  en: [
    "send (?:it|that|this|them|the (?:money|payment|transfer|funds)) (?:again|once more)", "send (?:again|once more)$", "re ?send (?:it|that|the (?:money|payment|transfer))", "re ?send$",
    "(?:pay|transfer) (?:it |him |her |them |that )?(?:again|once more)", "(?:try|retry) (?:the )?(?:payment|transfer|send)(?: again)?", "(?:try )?sending (?:it |the (?:money|payment) )?again",
    "retry (?:it|that)$", "do the (?:payment|transfer) again",
  ],
  es: ["(?:envia|enviar|manda|mandar)(?:lo|la)? (?:otra vez|de nuevo)", "(?:reenviar|reenvia)(?:lo)?$", "volver a (?:enviar|pagar|mandar)", "(?:paga|pagar)(?:lo)? (?:otra vez|de nuevo)"],
  pt: ["(?:envia|enviar|manda|mandar) (?:de novo|outra vez|novamente)", "reenvi(?:a|ar|e)(?: o (?:dinheiro|pagamento))?$", "pag(?:a|ar|ue) (?:de novo|outra vez|novamente)"],
  fr: ["(?:renvoie|renvoyer|envoie|envoyer)(?: (?:le|la))? (?:encore|a nouveau|de nouveau)", "renvoie (?:le|la|largent|le paiement)", "(?:repayer|payer a nouveau|refaire le (?:paiement|virement))"],
  hi: ["(?:फिर से|दोबारा|दुबारा) (?:भेज|भेजो|भेजें|भेज दो|पे करो)", "(?:phir se|phirse|dobara|dubara|fir se) (?:bhejo|bhej do|bhej|pay karo)", "(?:bhejo|bhej do) (?:phir se|dobara|fir se)"],
  ta: ["(?:மீண்டும்|திரும்ப) (?:அனுப்பு|அனுப்புங்கள்|அனுப்பவும்)", "(?:meendum|thirumba|marubadiyum) (?:anuppu|anupu|anuppunga|anupunga)"],
  ar: ["(?:ارسل|ابعت|حول|ادفع)(?:ه|ها| المبلغ| المال)? (?:مره اخرى|مره ثانيه|من جديد|تاني)", "اعد (?:الارسال|التحويل|الدفع)"],
  id: ["(?:kirim|transfer|bayar)(?: (?:lagi|ulang))$", "(?:kirim|transfer|bayar) (?:uangnya |itu |nya )?(?:lagi|ulang)", "(?:kirim|transfer|bayar)kan (?:lagi|ulang)"],
};

export const DISTRESS: Lists = {
  en: [
    "(?:want to|wanna|going to) die", "(?:want|going|thinking of|thinking about) (?:to )?(?:kill(?:ing)? myself|end(?:ing)? (?:my life|it all)|hurt(?:ing)? myself)",
    "kill myself", "end my (?:own )?life", "take my own life", "suicid(?:e(?! squad)|al)", "(?:hurt|harm|cut)(?:ting|ing)? myself on purpose", "self harm(?:ing)?", "i (?:want|am going|im going) to hurt myself",
    "(?:dont|do not) want to (?:live(?: any ?more)?$|live like this|be alive|be here any ?more|wake up(?: any ?more)?$)", "no (?:reason|point) (?:to live|to go on|in living|in going on)(?: any ?more)?$", "(?:better off|rather be) dead", "nothing (?:left )?to live for",
    "(?:cant|cannot|can not) (?:go on(?: any ?more| like this)?$|take (?:it|this) any ?more|live like this)", "(?:ive|i have|i) lost everything", "life is not worth (?:it|living)", "everyone would be better (?:off )?without me",
    "i (?:see|have) no way out",
  ],
  es: ["quiero morir(?:me)?", "(?:me quiero|quiero) (?:matar|suicidar)(?:me)?", "suicid(?:io|arme)", "no quiero (?:vivir|seguir viviendo)", "no puedo mas$", "lo he perdido todo", "perdi todo", "hacerme dano"],
  pt: ["quero morrer", "(?:quero|vou) me matar", "me matar$", "suicid(?:io|ar)", "nao quero (?:mais )?viver", "nao aguento mais$", "perdi tudo", "me machucar de proposito"],
  fr: ["je veux mourir", "(?:je veux|je vais) (?:me tuer|me suicider|en finir)", "suicid(?:e(?! squad)|er)", "(?:plus envie de|je ne veux plus) vivre", "jen peux plus$", "jai tout perdu", "me faire du mal"],
  hi: [
    "(?:मरना चाहता|मरना चाहती|मर जाना चाहता|मर जाना चाहती) (?:हूं|हूँ)", "आत्महत्या", "जीना नहीं चाहत(?:ा|ी)", "सब कुछ (?:खो दिया|बर्बाद हो गया)", "खुद को (?:नुकसान|खत्म)",
    "(?:marna|mar jana) (?:chahta|chahti) (?:hu|hoon|hun)", "jeena nahi (?:chahta|chahti)", "(?:aatmahatya|atmahatya|khudkushi)", "sab kuch (?:kho diya|barbaad ho gaya|barbad ho gaya)",
  ],
  ta: [
    "(?:சாக|இறக்க) (?:வேண்டும்|விரும்புகிறேன்)", "சாகணும்", "தற்கொலை", "வாழ (?:விரும்பவில்லை|பிடிக்கவில்லை)", "எல்லாவற்றையும் இழந்துவிட்டேன்", "எல்லாம் (?:போச்சு|இழந்தேன்)",
    "(?:saaganum|saganum|saaga poren)", "(?:tharkolai|tharkola)", "(?:vaazha|vazha) (?:pudikala|pidikkala)", "ellam (?:pochu|izhanthuten)",
  ],
  ar: ["اريد (?:ان )?(?:اموت|انتحر)", "(?:عايز|ابغى) (?:اموت|انتحر)", "(?:سانتحر|انتحار)", "لا اريد (?:ان )?اعيش", "خسرت كل شي(?:ء)?", "(?:اقتل|اوذي) نفسي", "لم اعد (?:احتمل|اتحمل)"],
  id: ["(?:saya|aku) (?:mau|ingin|pengen) mati", "bunuh diri", "(?:tidak|nggak|gak) (?:mau|ingin) hidup", "(?:sudah |udah )?(?:tidak|nggak|gak) kuat lagi", "(?:saya|aku) kehilangan segalanya", "menyakiti diri"],
};
