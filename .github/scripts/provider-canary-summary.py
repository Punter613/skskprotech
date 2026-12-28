"""Emit only bounded allowlisted telemetry, never raw backend log lines."""
import collections
import json
import re
import sys

MODELS = {"openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b", "gemini-3.6-flash"}
CATEGORIES = {"PROVIDER_QUOTA", "PROVIDER_TIMEOUT", "PROVIDER_UPSTREAM", "PROVIDER_NOT_CONFIGURED", "INVALID_PROVIDER_RESPONSE", "DIAGNOSIS_FAILURE"}
REASONS = {"GROQ_NOT_CONFIGURED", "PROVIDER_RETRYABLE_ERROR", "GROQ_RETRYABLE_ERROR", "RATE_LIMIT_EXCEEDED", "RESOURCE_EXHAUSTED", "REQUEST_TIMEOUT", "SERVER_ERROR", "UNAVAILABLE", "JSON_VALIDATE_FAILED"}
ROUTER = re.compile(r"^\[AI Router\] (Groq|Gemini) unavailable \(([^()\r\n]{1,128})\); falling back to (Groq|Gemini)\.$")
LEGACY = re.compile(r"^\[groqChat\] ([^;\r\n]{1,128}); routing same prompt to Gemini\.$")
HEADER = re.compile(r"^\[(groqChat|geminiChat)\] (request:|response:|request FAILED(?: after ([0-9]{1,9}) ms:)?)\s*\{")
DIAG = re.compile(r"^\[Diagnose\] Error:\s*\{")

def safe_reason(value):
    if value in REASONS:
        return value
    match = re.fullmatch(r"([A-Z_]+)_([1-5][0-9]{2})", value)
    return match[0] if match and (match[1] in REASONS or match[1] == "HTTP") else "UNCLASSIFIED"

def number(text, key, maximum=100000000):
    match = re.search(r"(?:^|[{\n,])\s*" + re.escape(key) + r":\s*([0-9]{1,9})(?=\s*[,}\n]|$)", text)
    return int(match[1]) if match and int(match[1]) <= maximum else None

def literal(text, key, allowed):
    match = re.search(r"(?:^|[{\n,])\s*" + re.escape(key) + r":\s*'([^'\r\n]{1,80})'(?=\s*[,}\n]|$)", text)
    return match[1] if match and match[1] in allowed else None

def block_event(header, text):
    match = HEADER.match(header)
    if match:
        provider = "groq" if match[1] == "groqChat" else "gemini"
        kind = "failure" if match[2].startswith("request FAILED") else ("request" if match[2] == "request:" else "response")
        event = {"provider": provider, "event": kind}
        if kind == "request":
            event["model"] = literal(text, "model", MODELS) or "UNLISTED"
        elif kind == "failure":
            event["status"] = number(text, "status", 599)
            event["elapsedMs"] = int(match[3]) if match[3] else number(text, "latencyMs")
        else:
            for key in ("latencyMs", "prompt_tokens", "completion_tokens", "total_tokens"):
                event[key] = number(text, key)
        return event
    if DIAG.match(header):
        return {"event": "diagnosis_error", "category": literal(text, "category", CATEGORIES) or "UNCLASSIFIED", "elapsedMs": number(text, "elapsedMs")}
    return None

def summarize(lines):
    counts = collections.Counter()
    events = collections.deque(maxlen=40)
    current = []
    def add(event):
        if event:
            counts[event.get("provider", "diagnose") + ":" + event["event"]] += 1
            events.append(event)
    for raw in lines:
        line = raw.rstrip("\r\n")
        router = ROUTER.fullmatch(line)
        legacy = LEGACY.fullmatch(line)
        if router or legacy or HEADER.match(line) or DIAG.match(line):
            current = []
            if router:
                add({"provider": router[1].lower(), "event": "fallback", "reason": safe_reason(router[2]), "to": router[3].lower()})
            elif legacy:
                add({"provider": "groq", "event": "fallback", "reason": safe_reason(legacy[1]), "to": "gemini"})
            else:
                current = [line[:16384]]
                if line.endswith("}"):
                    add(block_event(current[0], current[0]))
                    current = []
        elif current:
            if len(current) >= 100 or len(line) > 16384:
                current = []
            else:
                current.append(line)
                if line == "}":
                    add(block_event(current[0], "\n".join(current)))
                    current = []
    return {"observedCounts": dict(counts), "recentEvents": list(events), "truncated": sum(counts.values()) > len(events),
            "limitations": "Wrapper events only; SDK retries, failed-call token usage, exact provider timestamps and per-request correlation are not proven."}

def main():
    try:
        with open(sys.argv[1], encoding="utf-8", errors="replace") as log:
            result = summarize(log)
    except (OSError, IndexError):
        result = {"capture": "backend_log_unavailable"}
    print("CI_PROVIDER_TELEMETRY " + json.dumps(result, separators=(",", ":"), sort_keys=True))

if __name__ == "__main__":
    main()
