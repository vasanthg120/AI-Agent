import unittest

from app.integrations.tts.speakable import to_speakable

REPLY = """Here's the full pipeline from **Pantheras CRM** (synced 22 Dec). There's a single pipeline with all 19 deals sitting in one stage:

---

### 🔴 Overdue (13 deals)

| Deal | Value (₹) | Was Due |
|---|---|---|
| One off store setup | 8,14,613 | Apr 20 |
| Royalty - October 2026 | 1,18,000 | Nov 30 |

---

### 🟡 Open / No Due Date (6 deals)

- **20,000 caps** — `2,00,00,000`
* Ad fund - October 2026
1. See [the deal](https://example.com/d/1)

**Total open pipeline: ₹2.02 Cr** — almost all of it is the "20,000 caps" deal. Want me to dig into any of these?
"""


class ToSpeakableTest(unittest.TestCase):
    def test_reply_is_spoken_without_formatting(self):
        spoken = to_speakable(REPLY)
        for symbol in ("#", "*", "|", "---", "`", "🔴", "🟡", "](", "https://"):
            self.assertNotIn(symbol, spoken)
        self.assertEqual(
            spoken,
            "Here's the full pipeline from Pantheras CRM (synced 22 Dec). There's a single pipeline "
            "with all 19 deals sitting in one stage: Overdue (13 deals). "
            "One off store setup, 8,14,613, Apr 20. Royalty - October 2026, 1,18,000, Nov 30. "
            "Open / No Due Date (6 deals). 20,000 caps — 2,00,00,000. Ad fund - October 2026. "
            "See the deal. Total open pipeline: ₹2.02 Cr — almost all of it is the \"20,000 caps\" "
            "deal. Want me to dig into any of these?",
        )

    def test_plain_text_is_kept_and_stray_symbols_dropped(self):
        self.assertEqual(to_speakable("Hello there"), "Hello there")
        self.assertEqual(to_speakable("வணக்கம், எப்படி இருக்கீங்க?"), "வணக்கம், எப்படி இருக்கீங்க?")
        self.assertEqual(to_speakable("Use 2*3 and 4 * 5"), "Use 2 3 and 4 5")

    def test_long_text_is_cut_at_a_sentence(self):
        spoken = to_speakable("This is one sentence. " * 200, max_chars=100)
        self.assertLessEqual(len(spoken), 100)
        self.assertTrue(spoken.endswith("sentence."))

    def test_formatting_only_says_nothing(self):
        self.assertEqual(to_speakable("---\n\n|---|---|\n"), "")


if __name__ == "__main__":
    unittest.main()
