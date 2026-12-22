"""Optional browser regression test. Requires Playwright, Chromium and the two local captures."""

from pathlib import Path
import subprocess
import json

from playwright.sync_api import sync_playwright


def verify(page):
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.wait_for_selector("#treeB .card")
    assert (
        page.locator("#counts")
        .text_content()
        .startswith("39 common · 58 A only · 31 B only")
    )
    for side in ["A", "B"]:
        root = page.locator("#tree" + side + " .same").first
        root.locator(".name").first.click()
        assert page.locator("#paths .cur").count() == 2
        assert page.locator("#detail" + side + " pre").count() > 0
    page.locator("#key .moved").click()
    if not page.locator("#paths .cur.moved").count():
        page.click("#after")
    assert page.locator("#paths .cur.moved").count() == 2
    page.click("#counterpart")
    page.locator("#key .moved").click()
    page.click("#reportBtn")
    page.wait_for_selector("#tables td")
    page.select_option("#kind", "count")
    assert page.locator("#tables tbody tr").count() == 6
    page.locator("#statsCompare>summary").click()
    with page.expect_download() as download:
        page.click("#export")
    with download.value.path().open() as fp:
        diff = json.load(fp)
    for row in diff["pathA"]:
        if row["match"] is not None:
            peer = diff["pathB"][row["match"]]
            assert (
                peer["match"] == row["id"]
                and peer["kind"] == row["kind"]
                and peer["identity"] == row["identity"]
            )
    print(page.locator("#counts").text_content())
    print(page.evaluate(Path(__file__).with_suffix(".js").read_text()))
    page.set_viewport_size({"width": 390, "height": 844})
    assert (
        page.locator("#treeB").bounding_box()["y"]
        > page.locator("#treeA").bounding_box()["y"]
    )
    assert page.evaluate("()=>document.body.scrollWidth") <= 390
    page.click("#browse")
    page.fill("#q", "RGWPutObj::execute")
    page.click("#next")
    page.wait_for_selector("#details mark", state="attached")
    assert not errors, errors


if __name__ == "__main__":
    server = subprocess.Popen(
        [
            "uftrace-rgw",
            "web",
            "--no-open",
            "--port",
            "0",
            "--open",
            "upload-part-deep",
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        url = server.stdout.readline().strip()
        assert url.startswith("http://127.0.0.1:")
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            tab = browser.new_page(color_scheme="dark", reduced_motion="reduce")
            tab.goto(url + "#compare?A=upload-part-deep&B=get-object-test")
            verify(tab)
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=10)
