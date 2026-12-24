# /// script
# requires-python = ">=3.11"
# dependencies = ["pyarrow==22.0.0"]
# ///
"""Writes the Wikipedia library of the reranker bench: articles/*.html, documents.json, queries.json.

Every article of one part of Natural Questions, and every question two of its five annotators
answered. Nothing is picked: the questions were typed into Google by its users.
"""

import hashlib
import html
import json
import pathlib
import re
import sys
import urllib.request

import pyarrow.parquet as parquet

source = json.loads((pathlib.Path(__file__).parent / "wikipedia.json").read_text())
out = pathlib.Path(sys.argv[1])
(out / "articles").mkdir(parents=True, exist_ok=True)
file = out / "source.parquet"
if not file.exists():
    urllib.request.urlretrieve(source["url"], file)
with file.open("rb") as data:
    if hashlib.file_digest(data, "sha256").hexdigest() != source["sha256"]:
        sys.exit(f"{file}: sha256 mismatch")


def plain(markup: bytes) -> str:
    text = re.sub(r"<(sup|style|script)\b.*?</\1>", " ", markup.decode(errors="ignore"), flags=re.S)
    return " ".join(html.unescape(re.sub(r"<[^>]+>", " ", text)).split())


documents: dict[str, dict] = {}
queries = []
columns = ["document.title", "document.url", "document.html", "question.text", "annotations"]
for batch in parquet.ParquetFile(file).iter_batches(16, columns=columns):
    for row in batch.to_pylist():
        page = row["document"]
        # Another revision of an article would be a second right document.
        if page["title"] in documents:
            continue
        name = re.search(r"oldid=(\d+)", page["url"])[1] + ".html"
        url = html.unescape(page["url"]).replace(".org//", ".org/")
        documents[page["title"]] = {"id": name, "format": "html", "title": page["title"], "url": url}
        markup = page["html"].encode()
        (out / "articles" / name).write_bytes(markup)
        spans = {
            (a["start_byte"], a["end_byte"]): None
            for a in row["annotations"]["long_answer"]
            if a["candidate_index"] >= 0
        }
        if sum(a["candidate_index"] >= 0 for a in row["annotations"]["long_answer"]) < 2:
            continue
        queries.append(
            {
                "query": row["question"]["text"],
                "id": name,
                "answers": [plain(markup[start:end]) for start, end in spans],
            }
        )

(out / "documents.json").write_text(json.dumps(list(documents.values()), indent=1))
(out / "queries.json").write_text(json.dumps(queries, indent=1))
print(len(documents), "articles,", len(queries), "questions")
