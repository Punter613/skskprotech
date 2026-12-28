import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("summary", Path(__file__).with_name("provider-canary-summary.py"))
summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(summary)

class Capture(unittest.TestCase):
    def test_forced_failure_fixture(self):
        log = """[groqChat] request: {
  model: 'openai/gpt-oss-120b',
  messageRoles: ['user']
}
[groqChat] request FAILED { latencyMs: 305, status: 429, code: 'provider_error' }
[AI Router] Groq unavailable (RATE_LIMIT_EXCEEDED_429); falling back to Gemini.
[geminiChat] request: {
  model: 'gemini-3.6-flash'
}
[geminiChat] request FAILED after 10457 ms: {
  message: 'sensitive-provider-message',
  status: 503,
  code: 'UNAVAILABLE',
  details: 'secret-detail'
}
[Diagnose] Error: { category: 'PROVIDER_UPSTREAM', trace: 'TR-0123456789ABCDEF', elapsedMs: 11000 }
"""
        result = summary.summarize(log.splitlines())
        self.assertEqual(result["observedCounts"]["groq:request"], 1)
        self.assertIn({"provider":"groq","event":"fallback","reason":"RATE_LIMIT_EXCEEDED_429","to":"gemini"}, result["recentEvents"])
        self.assertIn({"provider":"gemini","event":"failure","status":503,"elapsedMs":10457}, result["recentEvents"])
        self.assertIn({"event":"diagnosis_error","category":"PROVIDER_UPSTREAM","elapsedMs":11000}, result["recentEvents"])
        for forbidden in ("sensitive-provider-message","secret-detail","TR-0123456789ABCDEF"):
            self.assertNotIn(forbidden,json.dumps(result))

    def test_unknown_reason_and_model_not_emitted(self):
        result = summary.summarize(["[AI Router] Groq unavailable (SECRET_TOKEN_503); falling back to Gemini.",
            "[geminiChat] request: { model: 'SECRET_MODEL' }", "SECRET_RAW_LOG",
            "[groqChat] response: {", "  latencyMs: 42,", "  usage: {", "    prompt_tokens: 123,", "    completion_tokens: 456,", "    total_tokens: 579", "  }", "}"])
        output=json.dumps(result)
        self.assertNotIn("SECRET",output)
        self.assertIn("UNCLASSIFIED",output)
        self.assertIn("UNLISTED",output)
        self.assertIn('"total_tokens": 579',output)

    def test_bounded_and_truncated(self):
        result=summary.summarize(["[AI Router] Groq unavailable (HTTP_503); falling back to Gemini."]*50)
        self.assertEqual(result["observedCounts"]["groq:fallback"],50)
        self.assertEqual(len(result["recentEvents"]),40)
        self.assertTrue(result["truncated"])

    def test_incomplete_record_not_invented(self):
        self.assertEqual(summary.summarize(["[geminiChat] response: {","  latencyMs: 4"])["recentEvents"],[])

if __name__ == "__main__":
    unittest.main()
