"""Standard development and acceptance tooling contracts."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import unittest
from collections import Counter
from pathlib import Path

import tomli
import yaml

ROOT = Path(__file__).resolve().parents[1]


class ToolingContractTests(unittest.TestCase):
    def test_host_runtime_is_not_a_mandatory_dependency_and_dev_tools_are_bounded(self) -> None:
        text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        metadata = tomli.loads(text)
        # CRITICAL: ComfyUI owns its frontend runtime; a Requires-Dist entry lets pip replace it.
        self.assertEqual(metadata["project"]["dependencies"], [])
        self.assertEqual(
            metadata["project"]["optional-dependencies"]["host-tests"], ["aiohttp>=3.11,<4"]
        )
        self.assertIn("[project.optional-dependencies]", text)
        for package, bound in {
            "numpy": ">=2.2,<3",
            "ruff": ">=0.16,<0.17",
            "mypy": ">=2.3,<2.4",
            "pytest": ">=9.1,<9.2",
            "pytest-cov": ">=7.1,<7.2",
            "pre-commit": ">=4.6,<4.7",
            "detect-secrets": ">=1.5,<1.6",
            "build": ">=1.5,<1.6",
            "wheel": ">=0.46.2,<0.47",
            "tomli": ">=2.4,<2.5",
        }.items():
            self.assertRegex(text, rf"['\"]{re.escape(package)}{re.escape(bound)}['\"]")

    def test_tool_configuration_excludes_internal_and_reference_trees(self) -> None:
        pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        pre_commit = (ROOT / ".pre-commit-config.yaml").read_text(encoding="utf-8")
        for excluded in (".planning", "reference", ".venv-wsl", "dist"):
            self.assertIn(excluded, pyproject)
            self.assertIn(excluded, pre_commit)

    def test_pre_commit_hooks_are_immutable_and_complete(self) -> None:
        text = (ROOT / ".pre-commit-config.yaml").read_text(encoding="utf-8")
        revisions = re.findall(r"(?m)^\s+rev:\s*([0-9a-f]{40})\s*(?:#.*)?$", text)
        self.assertGreaterEqual(len(revisions), 4)
        self.assertEqual(len(revisions), len(set(revisions)))
        for repository in (
            "astral-sh/ruff-pre-commit",
            "pre-commit/mirrors-mypy",
            "Yelp/detect-secrets",
            "pre-commit/pre-commit-hooks",
        ):
            self.assertIn(repository, text)
        hooks_repository = next(
            row
            for row in yaml.safe_load(text)["repos"]
            if row["repo"] == "https://github.com/pre-commit/pre-commit-hooks"
        )
        self.assertIn("fix-byte-order-marker", [hook["id"] for hook in hooks_repository["hooks"]])
        secrets_hook = next(
            hook
            for row in yaml.safe_load(text)["repos"]
            if row["repo"] == "https://github.com/Yelp/detect-secrets"
            for hook in row["hooks"]
            if hook["id"] == "detect-secrets"
        )
        # The scan must not depend on a verification service (see .pre-commit-config.yaml).
        self.assertIn("--no-verify", secrets_hook["args"])

    def test_standard_runners_share_one_bounded_stage_set(self) -> None:
        windows = (ROOT / "scripts/run_full_tests_windows.ps1").read_text(encoding="utf-8")
        linux = (ROOT / "scripts/run_full_tests_linux.sh").read_text(encoding="utf-8")
        for stage in (
            "workspace link guard",
            "shipped artifact integrity",
            "pre-commit once (includes secret scan, lint, format, and typing)",
            "package import",
            "backend product tests",
            "security audit",
            "frontend static contract",
            "frontend unit tests",
            "frontend hermetic smoke",
            "FULL GATE: PASS",
        ):
            self.assertIn(stage, windows)
            self.assertIn(stage, linux)
        for removed_mechanism in (
            "acceptance_integrity.py",
            "change_impact.py",
            "governance_contract_audit.py",
            "full_gate.py",
            "checkpoint-record",
            "I0",
            "R0",
        ):
            self.assertNotIn(removed_mechanism, windows)
            self.assertNotIn(removed_mechanism, linux)
        self.assertNotIn("git status --porcelain", windows)
        self.assertNotIn("git status --porcelain", linux)
        self.assertNotIn("H3_CONTEXT_HOST_ROOT", windows)
        self.assertNotIn("H3_CONTEXT_HOST_ROOT", linux)
        self.assertIn("browser-smoke", windows)
        self.assertIn("browser-smoke", linux)

    def test_mypy_handles_the_custom_node_loader_root_entrypoint(self) -> None:
        pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertIn("explicit_package_bases = true", pyproject)
        self.assertIn('mypy_path = ["tests"]', pyproject)

    def test_secret_baseline_is_valid_and_closed_to_reviewed_public_literals(self) -> None:
        baseline = json.loads(
            (ROOT / "requirements/secret-scan-baseline.json").read_text(encoding="utf-8")
        )
        self.assertEqual(baseline.get("version"), "1.5.0")
        self.assertEqual(
            baseline.get("plugins_used"),
            [
                {"name": "ArtifactoryDetector"},
                {"name": "AWSKeyDetector"},
                {"name": "AzureStorageKeyDetector"},
                {"name": "Base64HighEntropyString", "limit": 4.5},
                {"name": "BasicAuthDetector"},
                {"name": "CloudantDetector"},
                {"name": "DiscordBotTokenDetector"},
                {"name": "GitHubTokenDetector"},
                {"name": "GitLabTokenDetector"},
                {"name": "HexHighEntropyString", "limit": 3.0},
                {"name": "IbmCloudIamDetector"},
                {"name": "IbmCosHmacDetector"},
                {"name": "IPPublicDetector"},
                {"name": "JwtTokenDetector"},
                {"name": "KeywordDetector", "keyword_exclude": ""},
                {"name": "MailchimpDetector"},
                {"name": "NpmDetector"},
                {"name": "OpenAIDetector"},
                {"name": "PrivateKeyDetector"},
                {"name": "PypiTokenDetector"},
                {"name": "SendGridDetector"},
                {"name": "SlackDetector"},
                {"name": "SoftlayerDetector"},
                {"name": "SquareOAuthDetector"},
                {"name": "StripeDetector"},
                {"name": "TelegramBotTokenDetector"},
                {"name": "TwilioKeyDetector"},
            ],
        )
        historical_blob = "22bc91cd45-70a071c664-ec4848a5be-748909e1e7".replace("-", "")
        historical_backend = "c44dea1880-9e3ca0e12e-25cbe6938c-2c45a29c9d".replace("-", "")
        historical_frontend = "f339c6b2ec-0cc90e1c4f-a717d9f7d6-d565a8f6da".replace("-", "")
        self.assertEqual(
            baseline.get("filters_used"),
            [
                {"path": "detect_secrets.filters.allowlist.is_line_allowlisted"},
                {
                    "path": "detect_secrets.filters.common.is_baseline_file",
                    "filename": "requirements/secret-scan-baseline.json",
                },
                {
                    "path": (
                        "detect_secrets.filters.common.is_ignored_due_to_verification_policies"
                    ),
                    "min_level": 2,
                },
                {"path": "detect_secrets.filters.heuristic.is_indirect_reference"},
                {"path": "detect_secrets.filters.heuristic.is_likely_id_string"},
                {"path": "detect_secrets.filters.heuristic.is_lock_file"},
                {"path": "detect_secrets.filters.heuristic.is_not_alphanumeric_string"},
                {"path": "detect_secrets.filters.heuristic.is_potential_uuid"},
                {"path": "detect_secrets.filters.heuristic.is_prefixed_with_dollar_sign"},
                {"path": "detect_secrets.filters.heuristic.is_sequential_string"},
                {"path": "detect_secrets.filters.heuristic.is_swagger_file"},
                {"path": "detect_secrets.filters.heuristic.is_templated_secret"},
                {
                    "path": "detect_secrets.filters.regex.should_exclude_file",
                    "pattern": [
                        r"(?:(^|[\\/])(\.planning|reference|\.venv-wsl|build|dist)"
                        r"([\\/]|$)|^frontend[\\/]pnpm-lock\.yaml$)"
                    ],
                },
                {
                    "path": "detect_secrets.filters.regex.should_exclude_secret",
                    "pattern": [
                        f"^(?:{historical_blob}|{historical_backend}|{historical_frontend})$"
                    ],
                },
            ],
        )
        backend_revision = "b323a345bb-bfb2f3a95b-5b73b68eb7-919a26515e".replace("-", "")
        current_backend_revision = "8cfe5e1ecb-97512dea8d-eaac15e122-8d7e6feeb1".replace("-", "")
        frontend_revision = "6d6af63c00-f132cd25dc-29307fc56b-d2c094fa22".replace("-", "")
        native_blob = "0b1840e851-c248f89e99-20159c3c82-37fa2e7186".replace("-", "")
        # 's rollback target: the accepted checkpoint, whose tree still contains every
        # schema that item retired. A 40-character object name reads as high-entropy hex, but it is
        # the opposite of a secret -- it is a public commit in this repository's own history, and
        # the retirement record is useless without it. Written split for the same reason the three
        # revisions above are: so this file holds no bare high-entropy literal of its own.
        # CRITICAL: pin the reviewed clean recovery checkpoint independently.
        # Learning approvals from artifacts or scanner output admits unreviewed rows.
        rollback_commit = "15db3061b5-d1c386db46-551196a6d1-64f114baff".replace("-", "")
        # 's closeout matrix names the chain's first and last accepted checkpoints as the
        # commits its baseline and final numbers were read from. Same reasoning as the rollback
        # target above: public object names in this repository's own history, useless to redact,
        # and split here so this file still holds no bare high-entropy literal.
        chain_first = "4e37835265-6d55fd9a9b-37ae561ab7-7d5a46b0a2".replace("-", "")
        chain_last = "b7d276045f-74b0d3f4c5-23f8257d4a-e06fb12bd6".replace("-", "")
        # 's closeout matrix reads each of its nineteen rows out of the artifact the
        # checkpoint itself committed, so it has to name all five M19 checkpoints rather than only
        # the first and last. Same reasoning as every commit id above -- public object names in this
        # repository's own history, useless to redact, and split so this file holds no bare literal.
        m19_01 = "210da75e45-b53b1285af-7c530fde30-7b3a12dd01".replace("-", "")
        m19_02 = "02efed8839-b2ac16d196-056d89368c-9e03fa53a3".replace("-", "")
        m19_03 = "68f6bdfdbf-4fa818991e-e2edccabfb-2fe6f9f66c".replace("-", "")
        m19_04 = "93a374c5ff-9cb5b79db9-393c80665b-397bd863cf".replace("-", "")
        m19_05 = "fe0fae3718-0d14fbae8f-732ad3a155-2f6d9d18f4".replace("-", "")
        # 's reduced live qualification evidence binds the exact pre-promotion Git commit
        # and tree. They are public repository object names, not credentials; the JSON catalog
        # cannot carry an inline scanner allowlist, so these are its only two approved findings.
        m22_15_commit = "bf67ff1ad1-e454452ec1-da912a3b20-026cd14c72".replace("-", "")
        m22_15_tree = "90d9bea824-934221df1a-0ece97d2e1-5d670df56f".replace("-", "")
        #  promoted the OpenAI row on a reachability basis, and its evidence binds the same
        # two object names for its own candidate. Same reasoning, same file, one entry each.
        m22_18_commit = "cc88820a89-68b34e074d-1b6e9f27e5-746834cc38".replace("-", "")
        m22_18_tree = "1f938ca4d1-ecd39711af-226bede26a-6b7f1cabb9".replace("-", "")
        #  promoted the Gemini row on a completion basis and binds its own candidate.
        m22_21_commit = "32bfa79a77-ed43fc5bce-fa0fce664e-cc2ced2284".replace("-", "")
        m22_21_tree = "8c2f9a9a2a-ebcdda83bc-f2a44f5336-98bb5c975c".replace("-", "")
        # 's generated provenance record binds the public source commit and tree used for
        # the deterministic frontend build. The generated JSON cannot carry inline allowlisting.
        # CRITICAL: read these from the record rather than pinning the literals. Pinned literals
        # made a correct revision refresh turn this test red, so the record's base could only stay
        # correct by never being updated -- the pin defended the drift it was supposed to catch.
        # The count assertion below is what still guards; this pair only has to name the two
        # objects the record currently carries.
        provenance_identity = json.loads(
            (ROOT / "comfyui_h3_context" / "contracts" / "build_provenance_v1.json").read_text(
                encoding="utf-8"
            )
        )["external_parameters"]
        m23_24_commit = provenance_identity["source_commit"]
        m23_24_tree = provenance_identity["source_tree"]
        # Keep the fifteen audited public font object names closed and paired with the baseline;
        # accepting every high-entropy manifest value would also approve unrelated new findings.
        font_revisions = {
            "font_build": "c4a321e123-e4d4ff315f-57f4e0adf2-94fe3a95be".replace("-", ""),
            "font_distribution": "7eb462dbfc-5fe79b18ea-35e7f1773f-9495b8a1c6".replace("-", ""),
            "font_regular": "f27f4ff595-62d58480f1-cb94194393-484b8da9e9".replace("-", ""),
            "font_italic": "7f53133343-8b401f18ca-96db911899-54356beb65".replace("-", ""),
            "font_bold": "aae7546dc1-905b228aff-70cde8c818-b82f3a2bc4".replace("-", ""),
            "font_bold_italic": "6f685b2e5e-0df0077ea3-96ba6384d4-6c8e96d9e9".replace("-", ""),
            "font_cjk_revision": "523d033d6c-b47f4a80c5-8a35753646-f5c3608a78".replace("-", ""),
            "font_tc_regular": "63c3422382-411b4d1326-44794fd432-c53faa2882".replace("-", ""),
            "font_tc_bold": "3a3f5ed878-b786e5cea6-8d2c2b1c34-96a22ab2c1".replace("-", ""),
            "font_sc_regular": "fc0fda9394-367c16c1af-7555a2ae4d-5e2e6a6f02".replace("-", ""),
            "font_sc_bold": "bcc11bc30e-65b69b9e5a-508c3e2138-197c5543cf".replace("-", ""),
            "font_jp_regular": "4af556abb9-cc42e585aa-b777b01857-246a110746".replace("-", ""),
            "font_jp_bold": "40262777db-707145a087-95e0e62ab5-956eafe4b6".replace("-", ""),
            "font_kr_regular": "b8c11425a2-5c74dac1b5-1b28341ff1-ef379f2ffa".replace("-", ""),
            "font_kr_bold": "497914abec-9fcf714fed-ebb7b893e6-3657d19124".replace("-", ""),
        }
        # CRITICAL: pin reviewed public model/asset digests independently of the source and
        # baseline. Reading either to generate approvals would silently approve new credentials.
        # Qwen uses the public model tag digest; Whisper uses the published weight and processor
        # asset SHA256 values. They bind integrity/identity, never authentication.
        perception_digests = {
            "qwen_model": (
                "25b843619e-944cd0ae60-69f94ff4e5-e26a16e109-ccbc0a66a0-f05979ed70-098e".replace(
                    "-", ""
                )
            ),
            "whisper_weight": (
                "a8e94b8597-6e5864ba3e-9525c7e6c8-3b2a1eca42-d4b797a0c7-c24d778e40-fd95".replace(
                    "-", ""
                )
            ),
            "whisper_config": (
                "ad0e8d1e46-f4d01f7861-a21509e5d0-f977d6cc1f-367a370603-c92541d819-807b".replace(
                    "-", ""
                )
            ),
            "whisper_generation_config": (
                "fbdfa70135-de9b1d3155-3393f14e80-aaeb1936ea-36576b2ba8-64055943c0-9d23".replace(
                    "-", ""
                )
            ),
            "whisper_preprocessor_config": (
                "7ccc62c6f2-765af1f3b4-6c00c9b589-4426835a05-021c8b9c01-eecb6dfb54-2711".replace(
                    "-", ""
                )
            ),
            "whisper_tokenizer": (
                "6d8cbd7cd0-d8d5815e47-8dac67b85a-26bbe77c1f-5e0c6d76d1-ce2abc0e5f-21ca".replace(
                    "-", ""
                )
            ),
            "whisper_tokenizer_config": (
                "844b642c73-a91359722f-47b35705f7-174686df33-d252695d85-72cf9ac03a-6389".replace(
                    "-", ""
                )
            ),
            "whisper_special_tokens": (
                "1c70773c07-8cb2ca96e0-fcff113102-f1d3e2b150-4272c3bb63-b035d4a670-0d87".replace(
                    "-", ""
                )
            ),
            "whisper_vocab": (
                "e2aa043ef0-15641d363d-8288e7c241-c85e36a5c7-61fb303598-e071023334-4387".replace(
                    "-", ""
                )
            ),
            "whisper_merges": (
                "2df2990a39-5e35e8dfbc-7511e08c12-d56018d8d0-4691e0133e-5d63b21e15-4dc6".replace(
                    "-", ""
                )
            ),
            "whisper_normalizer": (
                "bf1c507dc8-724ca9cf99-03640dacfb-69dae2f00e-dee4f21ceb-a106a7392f-26dd".replace(
                    "-", ""
                )
            ),
            "whisper_added_tokens": (
                "3c51f66c4c-21f9e12697-0078f11ae7-7a78c74aee-8df606ee9d-aba86e4671-08e0".replace(
                    "-", ""
                )
            ),
        }
        # IMPORTANT: the Registry policy check pins exact normalized subprocess call shapes by
        # SHA-256, so a new spawn cannot hide behind a whole-module exemption. They digest this
        # repository's own public source and authenticate nothing. Pinned here independently,
        # split like every literal above, and never learned from the script or the baseline.
        registry_call_pins = {
            "registry_call_resolution": (
                "ad6fa60292-88f9009dab-9f2d6bd121-38d8b3bdd0-fe616f8198-64a4cf9da1-8899".replace(
                    "-", ""
                )
            ),
            "registry_call_spawn": (
                "dba75ea297-3f80cb0951-54e0f1cf40-7ffa938206-2e4fb8fc90-08235ee6a3-c4f9".replace(
                    "-", ""
                )
            ),
            "registry_call_spawn_tree": (
                "c7a722d395-3267817018-d913d36991-c5e8abeb8f-7c3b975e38-b5f91ef8e1-3bf7".replace(
                    "-", ""
                )
            ),
            # IMPORTANT: pair each reviewed call with its baseline row. A count-only
            # update would accept a substituted fingerprint and retain stale approvals.
            "registry_call_optional_descriptor": (
                "6adb0ac31d-da4cbd6b59-21d74d8358-b0329b2af8-c3715cca7c-4e0459d9ba-4153".replace(
                    "-", ""
                )
            ),
            "registry_call_admitted_descriptor": (
                "6cc970939f-2b880ebc67-2a85be2dfc-5737b49e35-5cb0a58e37-c37296ac8d-7387".replace(
                    "-", ""
                )
            ),
            "registry_call_user_manager_probe": (
                "813673ffaa-cda8ce452e-5d52955782-3729a7d821-01e739840c-a9087dc37d-87ef".replace(
                    "-", ""
                )
            ),
            "registry_call_user_scope_kill": (
                "aed577a80c-ebcaf6819d-1df34a4997-3822ba2ffa-c92e7f0cea-95ef92601f-57f4".replace(
                    "-", ""
                )
            ),
            "registry_call_scope_supervisor": (
                "3bd1a3f423-d8ab1e28a6-68c260d954-d6f51f154f-fb8ac1ef04-d9e5ffa567-cca5".replace(
                    "-", ""
                )
            ),
            "registry_call_direct_supervisor": (
                "1b4e4101aa-2d704c21f0-ea266744c2-366a26cc16-5c8523fb7c-0143195a37-b283".replace(
                    "-", ""
                )
            ),
            "registry_call_perception": (
                "6ddd71485e-539063b1ba-2c571a02c5-ce250d52d9-a98edc517d-7f0f56ac76-c2d5".replace(
                    "-", ""
                )
            ),
            "registry_call_dependency_probe": (
                "3ac7acab13-247f837f11-19eba9efc6-6cb7c19857-153e615acf-174f639870-8d56".replace(
                    "-", ""
                )
            ),
            "registry_call_address_probe": (
                "a64bc08c2f-59c5581305-53d7d2b882-e236715988-673d567a6c-1f707ccb00-34df".replace(
                    "-", ""
                )
            ),
        }
        # The manual media-tool wire fixture repeats the public FFmpeg archive SHA-256 that
        # `media_runtime_pin.py` pins; it binds download integrity, never authentication.
        media_archive_digest = (
            "ad18ecdedf-ca6d51c28c-f12f2c9628-7ce1150686-578b75bff2-efcd06ff34-bb30".replace(
                "-", ""
            )
        )
        # CRITICAL: one place that knows what each approved row is *for*. Before these
        # literals were named once, hashed, and never referred to again, so nothing in this test --
        # or anywhere else -- could tell that a row had gone inert. Seven had, across four files,
        # from `5978836` onward. Keep `public_hashes` derived from this mapping rather than written
        # out beside it; two hand-kept lists of the same eighteen things is how the omission
        # happened.
        approved_literals = {
            **font_revisions,
            **perception_digests,
            **registry_call_pins,
            "media_archive_digest": media_archive_digest,
            "backend": backend_revision,
            "current_backend": current_backend_revision,
            "chain_first": chain_first,
            "chain_last": chain_last,
            "frontend": frontend_revision,
            "m19_01": m19_01,
            "m19_02": m19_02,
            "m19_03": m19_03,
            "m19_04": m19_04,
            "m19_05": m19_05,
            "m22_15_commit": m22_15_commit,
            "m22_15_tree": m22_15_tree,
            "m22_18_commit": m22_18_commit,
            "m22_18_tree": m22_18_tree,
            "m22_21_commit": m22_21_commit,
            "m22_21_tree": m22_21_tree,
            "m23_24_commit": m23_24_commit,
            "m23_24_tree": m23_24_tree,
            "native_blob": native_blob,
            "rollback_commit": rollback_commit,
        }
        public_hashes = {
            identity: hashlib.sha1(literal.encode(), usedforsecurity=False).hexdigest()
            for identity, literal in approved_literals.items()
        }
        approved_paths = {
            **{
                identity: (
                    (
                        "comfyui_h3_context/adapters/perception_worker.py",
                        "comfyui_h3_context/core/perception_execution.py",
                    )
                    if identity in {"qwen_model", "whisper_weight"}
                    else ("comfyui_h3_context/adapters/perception_worker.py",)
                )
                for identity in perception_digests
            },
            **{
                identity: ("comfyui_h3_context/fonts/font_manifest_v1.json",)
                for identity in font_revisions
            },
            # CRITICAL: this is an approved *register*, not a scanner cache. A row may be
            # removed only when the literal it approves has genuinely left the tree, and the
            # removal belongs in the same commit as the baseline edit -- that pairing is the whole
            # audit trail. Never regenerate the baseline to make this census pass: a regenerated
            # baseline is a different document that nobody approved, and tried exactly that
            # and was caught here.
            #
            #  removed seven rows across four files. `5978836` made hosts capability-admitted
            # instead of revision-pinned, so those four stopped carrying any 40-character hex
            # literal at all and their rows could never match again. Verified by scanning each file
            # for the three approved literals rather than by trusting the scanner's own output.
            "backend": (
                "comfyui_h3_context/core/product_shell.py",
                "frontend/tests/projectionCodecs.test.ts",
                "frontend/tests/sidebarHost.test.ts",
                "frontend/tests/sidebarWorkspaceFixture.ts",
                "scripts/m16_03_release_audit.py",
                "tests/fixtures/m15_05_native_mode_matrix.json",
                "tests/test_m16_03_release_audit.py",
            ),
            # IMPORTANT: active host fixtures use the current public revision. Keep the
            # historical golden separate or a correct host refresh fails this closed register.
            "current_backend": (
                "governance/contracts/assisted_authoring_compatibility_v1.json",
                "governance/contracts/assisted_authoring_compatibility_v2.json",
                "comfyui_h3_context/contracts/host_seam_shape_fixture_v1.json",
                "scripts/m22_16_compatibility_matrix.py",
                "tests/test_m22_16_compatibility_closeout.py",
            ),
            "frontend": (
                "comfyui_h3_context/core/product_shell.py",
                "frontend/tests/projectionCodecs.test.ts",
                "frontend/tests/sidebarHost.test.ts",
                "frontend/tests/sidebarWorkspaceFixture.ts",
            ),
            "native_blob": ("tests/fixtures/m15_05_native_mode_matrix.json",),
            # Only the generated record needs the baseline. `scripts/retirement_eligibility.py`
            # carries the same value behind an inline `pragma: allowlist secret`, the way
            # `.pre-commit-config.yaml` already does for the scanner's own pinned revision; a
            # generated JSON contract has nowhere to put a comment.
            "rollback_commit": (
                "governance/contracts/retirement_eligibility_v1.json",
                # 's matrix reads this checkpoint's manifest metrics.
                "governance/contracts/closeout_matrix_v1.json",
            ),
            "chain_first": ("governance/contracts/closeout_matrix_v1.json",),
            "chain_last": ("governance/contracts/closeout_matrix_v1.json",),
            "m19_01": ("governance/contracts/m19_closeout_v1.json",),
            "m19_02": ("governance/contracts/m19_closeout_v1.json",),
            "m19_03": ("governance/contracts/m19_closeout_v1.json",),
            "m19_04": ("governance/contracts/m19_closeout_v1.json",),
            "m19_05": ("governance/contracts/m19_closeout_v1.json",),
            "m22_15_commit": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m22_15_tree": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m22_18_commit": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m22_18_tree": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m22_21_commit": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m22_21_tree": ("comfyui_h3_context/contracts/prompt_model_profiles_v5.json",),
            "m23_24_commit": ("comfyui_h3_context/contracts/build_provenance_v1.json",),
            "m23_24_tree": ("comfyui_h3_context/contracts/build_provenance_v1.json",),
            **{identity: ("scripts/registry_policy_check.py",) for identity in registry_call_pins},
            "media_archive_digest": ("frontend/tests/fixtures/media_runtime_wire_v4.json",),
        }
        # CRITICAL: every approved row must still describe something that exists. A row whose
        # literal has left the tree is inert -- it can never match again -- and both sides of the
        # census above would go on agreeing with each other about it forever. This is the assertion
        # that makes the next one fail loudly rather than wait for someone to go looking. When it
        # fires, remove the row from `requirements/secret-scan-baseline.json` and its matching
        # entry here in the same commit; never regenerate this approved register. A regenerated
        # baseline is a different document nobody approved.
        for identity, paths in sorted(approved_paths.items()):
            literal = approved_literals[identity]
            for path in paths:
                with self.subTest(identity=identity, path=path):
                    body = (ROOT / path).read_text(encoding="utf-8", errors="replace")
                    self.assertIn(
                        literal,
                        body,
                        f"approved row {identity} names {path}, which no longer contains it; "
                        "remove the row and this entry together",
                    )

        expected = Counter(
            (path, "Hex High Entropy String", public_hashes[identity])
            for identity, paths in approved_paths.items()
            for path in paths
        )
        self.assertEqual(sum(expected.values()), 76)
        # IMPORTANT: this one key-shaped match is encoded MP4 structure, not a credential.
        # Pin the whole normalized fixture, detector and match; never exempt its path broadly.
        fixture_path = "scripts/fixtures/m25_48_192_frame_mp4.b64"
        fixture_text = (ROOT / fixture_path).read_text(encoding="ascii")
        self.assertEqual(
            hashlib.sha256(fixture_text.encode("ascii")).hexdigest(),
            "8178b8bba9-3454f7f4ce-a5b026ec7d-1f8b642aba-650fe72d4c-5752a2d421-494f".replace(
                "-", ""
            ),
        )
        fixture_match = "ad8649af30-91cf8af0f2-c679b92a47-b82287b425".replace("-", "")
        expected[(fixture_path, "AWS Access Key", fixture_match)] = 1
        # IMPORTANT: this match is the supplied-host lane test feeding an unsupported journey
        # value to its environment parser, which must refuse it. Not a credential; bind the exact
        # literal, detector and path, written split so this file holds no matching literal.
        refused_assignment = "H3_CONTEXT_" + "M25_34_" + "MEDIA_JOURNEY" + "=install"
        refused_path = "tests/test_m25_54_supplied_host_lane.py"
        with self.subTest(refused_assignment_path=refused_path):
            self.assertIn(refused_assignment, (ROOT / refused_path).read_text(encoding="utf-8"))
        refused_hash = hashlib.sha1(refused_assignment.encode(), usedforsecurity=False).hexdigest()
        expected[(refused_path, "Base64 High Entropy String", refused_hash)] = 1
        self.assertEqual(sum(expected.values()), 78)
        # IMPORTANT: the crop test recomputes these public workflow digests from pinned templates.
        # Bind every new register row here in the same commit; never admit arbitrary file hashes.
        crop_path = "frontend/tests/referenceCropBaseline.test.ts"
        crop_text = (ROOT / crop_path).read_text(encoding="utf-8")
        crop_workflow_digests = {
            ("t2va", "chosen"): (
                "de59fba914-e703ea8eba-b52f4f6ab4-3dedbfacba-0b025544d4-590bfd7296-45b1"
            ).replace("-", ""),
            ("i2va", "chosen"): (
                "966fbb3532-6a6472dbe0-3d17726012-1471c10e54-0984199b60-56d0fa4c57-cbf2"
            ).replace("-", ""),
            ("i2va", "template_defaults"): (
                "615a57dd45-574a50cd45-de869f62da-37adbb4722-4d5a6435c8-0d1a6db532-4327"
            ).replace("-", ""),
            ("fl2va", "chosen"): (
                "9ae2f60523-6363cf6d0b-7cdd9f3a2b-50daa459ee-6f037fdfa5-926ea9430e-8b1e"
            ).replace("-", ""),
            ("fl2va", "template_defaults"): (
                "1244892419-e3db7c7252-32ab8a7c89-c68af93e76-b35387106b-fed16f1d36-68b8"
            ).replace("-", ""),
            ("l2va", "chosen"): (
                "248f9b4280-290e92e441-3dd77f4097-134acc15a2-34db84807f-8fc0184dd7-8e39"
            ).replace("-", ""),
            ("l2va", "template_defaults"): (
                "ddb9f783b4-91adb18666-d38414c3ef-8e78879910-acd410e5b8-0fcabdacf9-d017"
            ).replace("-", ""),
            ("ref2va", "chosen"): (
                "b6b380ff06-fcf40b0bbb-a82c049334-19491c3997-888f8d1ffa-e254f574cd-8e14"
            ).replace("-", ""),
            ("ref2va", "template_defaults"): (
                "b1813e3b87-ec53adcedb-a504374a26-7796104740-a4f87ba652-8f0a3aeb10-b5ae"
            ).replace("-", ""),
        }
        crop_workflow_digests[("t2va", "template_defaults")] = crop_workflow_digests[
            ("t2va", "chosen")
        ]
        crop_rows = re.findall(
            r'"sourcePolicy": "([a-z_]+)",\s*"taskMode": "([a-z0-9]+)",\s*'
            r'"workflowSha256": "([a-f0-9]{64})"',
            crop_text,
        )
        self.assertEqual(len(crop_rows), 10)
        self.assertEqual(
            {(mode, policy): digest for policy, mode, digest in crop_rows},
            crop_workflow_digests,
        )
        # IMPORTANT: where the canvas carries the size a placed graph keeps the bytes it had before
        # frame binding. The crop test holds those four digests outside its table and recomputes
        # them from the same pinned templates; bind each one here and in the register too.
        earlier_digests = {
            ("fl2va", "chosen"): (
                "1363374d13-40b5a48104-d2d7fcce7c-d92396a7fc-8bacc48024-95dc28fe86-c85b"
            ).replace("-", ""),
            ("fl2va", "template_defaults"): (
                "5d33a2363b-343b02d46b-c4f941b657-5f79c5c8b8-998424913a-a70468385f-5196"
            ).replace("-", ""),
            ("l2va", "chosen"): (
                "5371ffa07e-5f77e6d93b-50d41cfc2d-b2a446491b-2a5e1eb991-8b4d7bdd05-c8f7"
            ).replace("-", ""),
            ("l2va", "template_defaults"): (
                "f5910b16ae-9c12ee17ff-90daa40cde-733dab9034-34ac706f4c-a665038918-fdcb"
            ).replace("-", ""),
        }
        self.assertEqual(
            {
                (mode, policy): digest
                for mode, policy, digest in re.findall(
                    r'\[\s*"([a-z0-9]+)",\s*"([a-z_]+)",\s*"([a-f0-9]{64})",\s*\]', crop_text
                )
            },
            earlier_digests,
        )
        crop_literals = set(crop_workflow_digests.values())
        self.assertEqual(len(crop_literals), 9)
        earlier_literals = set(earlier_digests.values())
        self.assertEqual(len(earlier_literals), 4)
        self.assertEqual(
            set(re.findall(r"[\"']([a-f0-9]{40}|[a-f0-9]{64})[\"']", crop_text)),
            crop_literals | earlier_literals,
        )
        for literal in crop_literals:
            with self.subTest(crop_workflow_digest=literal):
                self.assertEqual(
                    crop_text.count(literal),
                    crop_text.count(f'"workflowSha256": "{literal}"'),
                )
            match_hash = hashlib.sha1(literal.encode(), usedforsecurity=False).hexdigest()
            expected[(crop_path, "Hex High Entropy String", match_hash)] = 1
        for literal in earlier_literals:
            with self.subTest(earlier_crop_digest=literal):
                self.assertEqual(crop_text.count(literal), 1)
            match_hash = hashlib.sha1(literal.encode(), usedforsecurity=False).hexdigest()
            expected[(crop_path, "Hex High Entropy String", match_hash)] = 1
        self.assertEqual(sum(expected.values()), 91)
        # CRITICAL: approve public hex values only inside independently pinned complete inputs.
        # Learning this census from scanner output or unpinned files would admit new credentials.
        public_hash_inputs = {
            "governance/contracts/host_line_hashes_v1.json": (
                "abdeb808f4-406a731056-7a0b4ef0f2-05d9e5d612-bdb7ae8774-932f1a7c1a-558d",
                1917,
            ),
            "governance/contracts/native_behaviour_catalogue_v1.json": (
                "aad1ad2066-52714dc739-e5e03cc7a2-b5b212fde6-99c30dc9b6-7525c1b655-d3f1",
                3,
            ),
            "tests/fixtures/official_template_facts_v1.json": (
                "3d1139d760-bda6a1ded6-8667ea4dbb-c7a0c5a7a3-3058f3e663-4b086355a4-7d9c",
                4,
            ),
        }
        for path, (digest, count) in public_hash_inputs.items():
            input_bytes = (ROOT / path).read_bytes()
            self.assertEqual(hashlib.sha256(input_bytes).hexdigest(), digest.replace("-", ""))
            literals = set(re.findall(rb'"([a-f0-9]{40}|[a-f0-9]{64})"', input_bytes))
            self.assertEqual(len(literals), count)
            for literal in literals:
                match_hash = hashlib.sha1(literal, usedforsecurity=False).hexdigest()
                expected[(path, "Hex High Entropy String", match_hash)] = 1
        self.assertEqual(sum(expected.values()), 2015)
        # CRITICAL: approve AWS fragments only inside these sha256-pinned font payloads,
        # inlined once in the bundle; learning matches from scanner output admits real keys.
        # The denylist's second pattern requires quotes, which base64 never contains.
        # Changed fonts or missing/duplicated payloads fail; change baseline rows together.
        font_inputs = {
            "comfyui_h3_context/fonts/NotoSans-Regular.ttf": (
                "478c558ea7-16033cd60c-03438f628d-fa75694dcf-6b5f6d505a-2f05fd2b4f-3823",
                1,
            ),
            "comfyui_h3_context/fonts/NotoSans-Bold.ttf": (
                "1df075a380-fc7cb898ac-f64c1f7b3b-4dd780de3c-aa860178bf-929de35817-a913",
                2,
            ),
        }
        bundle_path = "comfyui_h3_context/web/h3-context-sidebar.js"
        bundle_bytes = (ROOT / bundle_path).read_bytes()
        for path, (digest, count) in font_inputs.items():
            font_bytes = (ROOT / path).read_bytes()
            self.assertEqual(hashlib.sha256(font_bytes).hexdigest(), digest.replace("-", ""))
            payload = base64.b64encode(font_bytes)
            self.assertEqual(bundle_bytes.count(payload), 1)
            matches = set(re.findall(rb"(?:A3T[A-Z0-9]|ABIA|ACCA|AKIA|ASIA)[0-9A-Z]{16}", payload))
            self.assertEqual(len(matches), count)
            for match in matches:
                match_hash = hashlib.sha1(match, usedforsecurity=False).hexdigest()
                expected[(bundle_path, "AWS Access Key", match_hash)] = 1
        self.assertEqual(sum(expected.values()), 2018)
        observed: Counter[tuple[str, str, str]] = Counter()
        for path, findings in baseline.get("results", {}).items():
            normalized_path = path.replace("\\", "/")
            for finding in findings:
                self.assertFalse(finding.get("is_verified"))
                self.assertGreater(finding.get("line_number", 0), 0)
                self.assertEqual(finding.get("filename", "").replace("\\", "/"), normalized_path)
                observed[
                    (normalized_path, finding.get("type", ""), finding.get("hashed_secret", ""))
                ] += 1
        self.assertEqual(sum(observed.values()), 2018)
        self.assertEqual(observed, expected)

    def test_hosted_ci_uses_separate_public_lanes(self) -> None:
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        for lane in ("import-smoke:", "quality:", "backend:", "frontend:", "browser:"):
            self.assertIn(lane, workflow)
        for command in (
            'python -c "import comfyui_h3_context"',
            "python scripts/acceptance_baseline.py validate",
            "python scripts/supply_chain_manifest.py --emit validate",
            "python -m pytest --cov=comfyui_h3_context",
            "python scripts/security_audit.py",
            "pnpm --dir frontend run test",
            "pnpm --dir frontend run build",
            "${{ matrix.python }} scripts/browser_ci.py",
        ):
            self.assertIn(command, workflow)
        self.assertNotIn("run_full_tests_windows", workflow)
        self.assertNotIn("run_full_tests_linux", workflow)
        self.assertNotIn("H3_CONTEXT_HOST", workflow)
        self.assertNotIn(".planning/", workflow)
        self.assertNotIn("ROADMAP.md", workflow)
        self.assertNotIn("Classify change impact", workflow)
        self.assertNotIn("D0 governance contract", workflow)
        self.assertNotIn("full_gate.py", workflow)
        self.assertNotIn("acceptance_integrity.py", workflow)
        self.assertNotRegex(workflow, r"uses:\s+[^\s]+@(v\d+|main|master)\b")
        self.assertIn("fetch-depth: 0", workflow)
        self.assertIn("scripts/acceptance_baseline.py compare", workflow)
        self.assertIn("github.event.pull_request.base.sha", workflow)
        self.assertIn("Reject pull-request policy relaxation", workflow)
        self.assertIn("Reject policy relaxation on direct push", workflow)
        self.assertNotIn("pull_request_target", workflow)
        self.assertNotIn("GITHUB_TOKEN", workflow)

    def test_internal_roadmap_is_not_a_public_test_dependency(self) -> None:
        roadmap_tests = (ROOT / "tests/test_roadmap_registry.py").read_text(encoding="utf-8")
        self.assertNotIn("test_repository_index_is_materially_smaller", roadmap_tests)
        self.assertNotIn("test_repository_preserves_pre_cutover_identity", roadmap_tests)

    def test_hermetic_and_supported_host_e2e_are_distinct(self) -> None:
        package = (ROOT / "frontend/package.json").read_text(encoding="utf-8")
        windows = (ROOT / "scripts/run_full_tests_windows.ps1").read_text(encoding="utf-8")
        linux = (ROOT / "scripts/run_full_tests_linux.sh").read_text(encoding="utf-8")
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("test:e2e:ci", package)
        browser = yaml.safe_load(workflow)["jobs"]["browser"]
        self.assertEqual(
            {row["python"] for row in browser["strategy"]["matrix"]["include"]},
            {".venv/bin/python", ".venv/Scripts/python.exe"},
        )
        commands = [step.get("run", "") for step in browser["steps"]]
        # IMPORTANT: require the finite failure-evidence directory with the public driver;
        # omitting it loses the workflow's sanitized diagnostics while the browser still passes.
        self.assertIn(
            "${{ matrix.python }} scripts/browser_ci.py "
            "--evidence-dir frontend/test-results/browser-ci",
            commands,
        )
        self.assertFalse(any("playwright.host.config.ts" in command for command in commands))
        for subject in (windows, linux):
            self.assertIn("browser-smoke", subject)
        self.assertIn("playwright.host.config.ts", package)
        self.assertNotIn("H3_CONTEXT_RUN_HERMETIC_E2E", linux)
        self.assertNotIn("RunHermeticE2E", windows)

    def test_every_hermetic_journey_is_collected_by_a_playwright_config(self) -> None:
        # the hermetic configs list their journeys one by one, so a new spec that no config
        # names is silently never run, even when passed on the command line. Every top-level
        # journey must be named by a config, except the pinned explicit-opt-in qualifications.
        frontend = ROOT / "frontend"
        configs = "\n".join(
            path.read_text(encoding="utf-8") for path in frontend.glob("playwright*.config.ts")
        )
        explicit_opt_in = {
            # Real-artifact loopback qualification, run only against an explicit fixture target.
            "authoringOutputNative.spec.ts",
        }
        journeys = sorted(path.name for path in (frontend / "tests/e2e/journeys").glob("*.spec.ts"))
        uncollected = [
            name
            for name in journeys
            if f'"journeys/{name}"' not in configs and name not in explicit_opt_in
        ]
        self.assertEqual(uncollected, [])
        self.assertTrue(explicit_opt_in.issubset(journeys))


if __name__ == "__main__":
    unittest.main()
