import json
import os
import pathlib
import subprocess

from playwright.sync_api import sync_playwright


ROOT = pathlib.Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".hermes" / "browser-artifacts"


def start_fixture_server():
    process = subprocess.Popen(
        ["node", "--import", "tsx", "tests/browser/fixture-server.ts"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    line = process.stdout.readline()
    if not line:
        stderr = process.stderr.read() if process.stderr else ""
        raise AssertionError(f"fixture server did not start: {stderr}")
    return process, json.loads(line)


def test_stage8_authenticated_onboarding_exposes_staged_fact_review_controls():
    process, fixture = start_fixture_server()
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    try:
        with sync_playwright() as playwright:
            executable = os.environ.get("JOBSCAN_BROWSER_EXECUTABLE")
            browser = playwright.chromium.launch(
                headless=True,
                executable_path=executable,
            )
            page = browser.new_page(viewport={"width": 1280, "height": 900})

            page.goto(f"{fixture['origin']}/?token={fixture['token']}")
            page.get_by_role("heading", name="Profile onboarding").wait_for()
            artifact = ARTIFACTS / "stage8-onboarding-review-red.png"
            page.screenshot(path=artifact, full_page=True)

            accepted = page.locator('[data-fact-id="accept-name"]')
            edited = page.locator('[data-fact-id="edit-email"]')
            rejected = page.locator('[data-fact-id="reject-note"]')
            accepted.get_by_role("button", name="Accept staged fact").wait_for()
            assert accepted.get_by_role("button", name="Accept staged fact").is_visible()
            assert edited.get_by_role("button", name="Edit staged fact").is_visible()
            assert rejected.get_by_role("button", name="Reject staged fact").is_visible()

            accepted.get_by_role("button", name="Accept staged fact").click()
            page.get_by_text("Staged fact accepted.", exact=True).wait_for()
            page.get_by_text("Synthetic Accepted Name", exact=True).wait_for()

            page.on("dialog", lambda dialog: dialog.accept("after@example.test"))
            edited.get_by_role("button", name="Edit staged fact").click()
            page.get_by_text("Staged fact edited and accepted.", exact=True).wait_for()
            page.get_by_text("after@example.test", exact=True).wait_for()

            rejected.get_by_role("button", name="Reject staged fact").click()
            page.get_by_text("Staged fact rejected.", exact=True).wait_for()

            state = page.evaluate(
                """async ({token}) => {
                    const response = await fetch('/api/state', {
                        headers: {authorization: `Bearer ${token}`},
                    });
                    return response.json();
                }""",
                {"token": fixture["token"]},
            )
            review = next(profile for profile in state["profiles"] if profile["slug"] == "review")
            facts = {fact["id"]: fact for fact in review["facts"]}
            assert facts["accept-name"]["provenance"] == f"import:{fixture['importId']}"
            assert facts["edit-email"]["value"] == "after@example.test"
            assert facts["edit-email"]["provenance"] == f"import:{fixture['importId']}"
            assert "reject-note" not in facts
            assert state["stagedImports"][0]["status"] == "resolved"
            assert all(item["status"] != "staged" for item in state["stagedImports"][0]["items"])
            page.screenshot(path=ARTIFACTS / "stage8-onboarding-review-green.png", full_page=True)
            browser.close()
    finally:
        process.terminate()
        process.wait(timeout=10)


def test_stage8_onboarding_queue_and_receipt_inspection_without_submission():
    process, fixture = start_fixture_server()
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    try:
        with sync_playwright() as playwright:
            launch = {"headless": True}
            executable = os.environ.get("JOBSCAN_BROWSER_EXECUTABLE")
            if executable:
                launch["executable_path"] = executable
            browser = playwright.chromium.launch(**launch)
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            console_errors = []
            page.on("console", lambda message: console_errors.append(message.text) if message.type == "error" else None)
            page.on("pageerror", lambda error: console_errors.append(str(error)))

            page.goto(f"{fixture['origin']}/?token={fixture['token']}")
            page.get_by_role("heading", name="Jobscan local control plane").wait_for()

            assert page.url == f"{fixture['origin']}/"
            assert fixture["token"] not in page.content()

            for dependency in ("model", "browser", "sources"):
                card = page.locator(f'[data-dependency="{dependency}"]')
                assert card.get_attribute("data-ready") == "false"
                assert "Unavailable" in card.inner_text()

            page.get_by_label("Profile slug").fill("platform")
            page.get_by_label("Target role").fill("Platform Director")
            page.get_by_role("button", name="Create profile").click()
            try:
                page.locator("#profiles td", has_text="platform").first.wait_for(timeout=5000)
            except Exception as error:
                raise AssertionError(
                    f"profile mutation did not render; message={page.locator('#profile-message').inner_text()!r}; "
                    f"console={console_errors!r}"
                ) from error

            page.get_by_label("Fact profile").select_option("platform")
            page.get_by_label("Fact ID").fill("identity-name")
            page.get_by_label("Fact field").fill("identity.name")
            page.get_by_label("Fact value").fill("Sensitive Synthetic Name")
            page.get_by_label("Fact provenance").fill("owner:web")
            page.get_by_role("button", name="Add verified fact").click()
            page.get_by_text("owner:web", exact=True).wait_for()

            assert page.get_by_text("Synthetic title matched", exact=True).is_visible()
            assert page.get_by_text("queued", exact=True).is_visible()
            assert page.get_by_text("automation_blocked", exact=True).first.is_visible()
            assert page.get_by_text("synthetic authentication checkpoint", exact=True).first.is_visible()
            assert page.get_by_text(fixture["receiptHash"], exact=True).is_visible()
            assert "Applications are off" in page.locator("#application-status").inner_text()

            page.get_by_label("Daily application quota").fill("3")
            page.get_by_label("Concurrent workers").fill("2")
            page.get_by_role("button", name="Save quotas").click()
            page.get_by_text("Quotas saved.", exact=True).wait_for()

            page.on("dialog", lambda dialog: dialog.accept("ENABLE APPLICATIONS"))
            page.get_by_role("button", name="Enable applications", exact=True).click()
            page.get_by_text("Applications enabled.", exact=True).wait_for()
            page.locator("#application-status", has_text="Applications are enabled").wait_for()
            page.get_by_role("button", name="Disable applications", exact=True).click()
            page.get_by_text("Applications disabled.", exact=True).wait_for()
            page.locator("#application-status", has_text="Applications are off").wait_for()

            page.get_by_role("button", name="Create database backup", exact=True).click()
            page.get_by_text("Backup created:", exact=False).wait_for()
            assert list(pathlib.Path(fixture["root"]).joinpath("backups").glob("jobscan-*.db"))

            generated = [
                pathlib.Path(fixture["root"]) / "resumes" / "profile" / "resume.md",
                pathlib.Path(fixture["root"]) / "applications" / "job" / "receipt.json",
                pathlib.Path(fixture["root"]) / "browser" / "sessions" / "state.json",
            ]
            for artifact in generated:
                artifact.parent.mkdir(parents=True, exist_ok=True)
                artifact.write_text("synthetic", encoding="utf-8")
            page.get_by_label("Deletion scope").select_option("generated-artifacts")
            page.get_by_label("Type DELETE to confirm").fill("DELETE")
            page.get_by_role("button", name="Delete selected scope", exact=True).click()
            page.get_by_text("Deleted scope: generated-artifacts", exact=True).wait_for()
            assert all(not artifact.exists() for artifact in generated)

            page.screenshot(path=ARTIFACTS / "stage8-ui.png", full_page=True)
            assert not console_errors
            browser.close()
    finally:
        process.terminate()
        process.wait(timeout=10)
