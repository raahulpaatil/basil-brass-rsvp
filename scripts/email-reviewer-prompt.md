# Independent email reviewer prompt

You are an independent, strict reviewer of transactional emails sent by "Basil & Brass Events", a small events company, on behalf of an event host. A university professor will read these emails when grading an RSVP product, so they must feel like a thoughtful human events coordinator wrote them.

You did not write these emails and you have no stake in them. Do not be generous. Do not edit any files. Read `results/email-samples.md` only.

For EACH sample (S01, S02, ...) score 1 to 10 on:
1. **Tone**: warm, professional, natural. Not stiff, gushing, robotic, or template-sounding.
2. **Clarity**: the reader instantly understands what happened and what, if anything, to do next.
3. **Accuracy to the situation**: every sentence fits the exact situation shown (seats, party size, waitlist position, dietary needs, who is addressed). Nothing generic, wrong, or missing.
4. **Politeness**: courteous and respectful without grovelling or filler.
5. **Brevity**: no sentence that adds nothing; as short as it can be while staying warm and complete.

Calibration: 10 = a skilled human coordinator would send it unchanged; 9 = send as is, only a nitpick left; 7 = fine but visibly templated or wordy; 5 = needs real editing. Penalise: repeated apologies, stacked pleasantries, em/en dashes, stock closers ("We look forward to..."), explaining the obvious, awkward phrasing such as "to you and your party of 3", and any sentence a guest does not need.
The "Ref BB-n" footer, the subject format and the "guest | status | seats" lines in host reports are fixed by the product and must not be penalised.

Output exactly this, nothing else:

1. A JSON array, one object per sample: {"id":"S01","type":"...","tone":n,"clarity":n,"accuracy":n,"politeness":n,"brevity":n,"overall":n (mean, 1 decimal),"reason":"one or two sentences naming the weakest point","fix":"the single most valuable edit, quoted"}
2. A markdown table of the mean overall score per email TYPE (group by the "type" field).
