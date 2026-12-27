from collections import OrderedDict
from types import SimpleNamespace

from fastapi.testclient import TestClient
import numpy as np
import torch

from app.agents.vision_agent import VisionAgent
from app.config.settings import Settings, settings
from app.main import app
from app.models.grounding_dino_engine import GroundingDinoEngine
from app.services.confidence_calibration import apply_class_thresholds, parse_class_thresholds
from app.services.device import describe_hardware, is_oom_error
from app.tracking import associate_boxes_hungarian


def test_trusted_proxy_rate_limit_headers(monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_per_minute", 1)
    monkeypatch.setattr(settings, "trusted_proxy_ips", "10.0.0.1")

    with TestClient(app) as client:
        # Untrusted proxy ('testclient' not in 10.0.0.1) cannot spoof different IPs via X-Forwarded-For
        assert client.get("/models/status", headers={"X-Forwarded-For": "1.1.1.1"}).status_code == 200
        assert client.get("/models/status", headers={"X-Forwarded-For": "2.2.2.2"}).status_code == 429

        # Once testclient is trusted, different X-Forwarded-For headers get independent buckets
        monkeypatch.setattr(settings, "trusted_proxy_ips", "testclient, 10.0.0.0/8")
        assert client.get("/models/status", headers={"X-Forwarded-For": "8.8.4.4"}).status_code == 200
        assert client.get("/models/status", headers={"X-Forwarded-For": "9.9.9.9"}).status_code == 200


def test_hungarian_association():
    prev_tracks = [
        {"label": "person", "tracking_id": 1, "bounding_box": {"x1": 10, "y1": 10, "x2": 50, "y2": 90}},
        {"label": "person", "tracking_id": 2, "bounding_box": {"x1": 120, "y1": 10, "x2": 160, "y2": 90}},
    ]
    new_dets = [
        {"label": "person", "bounding_box": {"x1": 122, "y1": 12, "x2": 162, "y2": 92}},
        {"label": "person", "bounding_box": {"x1": 11, "y1": 11, "x2": 51, "y2": 91}},
    ]
    matches = associate_boxes_hungarian(new_dets, prev_tracks, iou_threshold=0.30)
    assert sorted(matches) == [(0, 1), (1, 0)]


def test_hardware_smart_switching_oom_and_auto_routing(monkeypatch):
    assert is_oom_error(RuntimeError("CUDA error: out of memory")) is True
    assert is_oom_error(RuntimeError("normal runtime error")) is False

    hw = describe_hardware("cpu", "auto")
    assert hw["device"] == "cpu"
    assert hw["dtype"] == "float32"
    assert hw["gpu_available"] is False

    class _RtDetrStub:
        def can_handle_targets(self, _t):
            return True

        def detect(self, _img, _thresh, target_labels=None):
            return [{
                "class_id": 0,
                "label": "chair",
                "confidence": 0.85,
                "bounding_box": {"x1": 10.0, "y1": 10.0, "x2": 60.0, "y2": 80.0},
                "source": "rt_detr",
                "localized": True,
            }]

    class _CountingModel:
        def __init__(self):
            self.calls = 0

        def analyze(self, _img):
            self.calls += 1
            return {"caption": "", "candidates": ["chair"], "detections": []}

        def detect(self, *_a, **_kw):
            self.calls += 1
            return []

    agent = VisionAgent()
    agent._initialized = True
    agent.rt_detr = _RtDetrStub()
    agent.florence = _CountingModel()
    agent.grounding = _CountingModel()
    monkeypatch.setattr(
        "app.agents.vision_agent.describe_hardware",
        lambda *_a, **_kw: {"device": "cpu", "gpu_available": False, "gpu_name": None},
    )

    bal_cpu = agent.process_image(np.zeros((120, 160, 3), dtype=np.uint8), profile="balanced")
    assert bal_cpu["models_used"] == ["RT-DETR"]
    assert agent.florence.calls == 0

    calls = {"n": 0, "force_cpu": []}

    def _oom_once(image_bgr, profile="comprehensive", **kwargs):
        calls["n"] += 1
        calls["force_cpu"].append(bool(kwargs.get("force_cpu", False)))
        if calls["n"] == 1:
            raise RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")
        return {
            "success": True,
            "inference_mode": "local",
            "models_used": ["RT-DETR"],
            "targets": [],
            "found": None,
            "target_results": [],
            "detections": [],
            "scene": {"total_objects": 0, "objects": [], "description": "Recovered."},
            "warnings": [],
            "image_info": {"original_width": 160, "original_height": 120},
            "timings_ms": {"total_ms": 1.0},
        }

    monkeypatch.setattr(agent, "_process_local", _oom_once)
    monkeypatch.setattr(
        "app.agents.vision_agent.describe_hardware",
        lambda *_a, **_kw: {"device": "cuda", "gpu_available": True, "gpu_name": "Tesla T4"},
    )
    rec = agent.process_image(np.zeros((120, 160, 3), dtype=np.uint8))
    assert calls["n"] == 2
    assert calls["force_cpu"] == [False, True]
    assert rec["compute"]["compute_target"] == "local_cpu"
    assert any("CUDA OOM recovery" in w for w in rec["warnings"])


def test_speed_threshold_scaling_and_token_cache():
    clean_settings = Settings(_env_file=None)
    assert clean_settings.balanced_box_threshold == 0.35
    assert clean_settings.comprehensive_box_threshold == 0.30
    assert clean_settings.text_threshold == 0.30
    assert clean_settings.min_confidence_threshold == 0.30

    parsed_cls = parse_class_thresholds('{"person": 0.40, "crack": 0.20}')
    filtered = apply_class_thresholds(
        [
            {"label": "person", "confidence": 0.35},
            {"label": "crack", "confidence": 0.25},
            {"label": "bottle", "confidence": 0.28},
            {"label": "cup", "confidence": 0.32},
        ],
        parsed_cls,
        default_threshold=settings.min_confidence_threshold,
    )
    assert [d["label"] for d in filtered] == ["crack", "cup"]

    gd = GroundingDinoEngine.__new__(GroundingDinoEngine)
    gd.device = "cpu"
    gd._prompt_token_cache = OrderedDict()
    tok_calls = {"n": 0}

    def _fake_tok(prompt, **_kw):
        tok_calls["n"] += 1
        return {"input_ids": torch.tensor([[1, 2, 3]])}

    gd.processor = SimpleNamespace(tokenizer=_fake_tok)
    gd._tokenize_prompt_cached("bottle. cup.")
    gd._tokenize_prompt_cached("bottle. cup.")
    assert tok_calls["n"] == 1

    agent = VisionAgent()
    agent._initialized = True
    batch_used = {"n": 0}

    class _BatchGrounding:
        def detect(self, *_a, **_kw):
            return [{"label": "weak", "confidence": 0.22, "bounding_box": {"x1": 10, "y1": 10, "x2": 50, "y2": 50}, "source": "grounding_dino"}]

        def detect_batch(self, imgs, *_a, **_kw):
            batch_used["n"] += len(imgs)
            return [[] for _ in imgs]

    agent.grounding = _BatchGrounding()
    res_tiled = agent.process_image(
        np.zeros((900, 1200, 3), dtype=np.uint8),
        profile="comprehensive",
        targets=["weak"],
        tiling=True,
        zoom_verify=False,
    )
    assert batch_used["n"] == 4
    assert res_tiled["detections"] == []


def test_attribute_aware_targeting_and_rtdetr_routing():
    from app.models.rtdetr_engine import RtDetrEngine
    from app.services.targeting import match_target_label

    assert match_target_label("blue mug", ["red mug"]) is None
    assert match_target_label("red car", ["red apple"]) is None
    assert match_target_label("red coffee mug", ["red mug"]) == "red mug"

    probe = RtDetrEngine.__new__(RtDetrEngine)
    probe._normalized_vocab = {"backpack", "bottle", "chair"}
    assert probe.can_handle_targets(["backpack"]) is True
    assert probe.can_handle_targets(["red backpack"]) is False


def test_wbf_cross_view_consensus_and_prompt_token_split():
    from PIL import Image
    from app.services.detection_merger import deduplicate

    dets = [
        {
            "label": "cup",
            "confidence": 0.80,
            "bounding_box": {"x1": 10.0, "y1": 10.0, "x2": 50.0, "y2": 60.0},
            "source": "grounding_dino",
        },
        {
            "label": "cup",
            "confidence": 0.78,
            "bounding_box": {"x1": 11.0, "y1": 11.0, "x2": 51.0, "y2": 61.0},
            "source": "grounding_dino",
            "tta_view": "hflip",
        },
    ]
    merged = deduplicate(dets, iou_threshold=0.50)
    assert len(merged) == 1
    assert merged[0]["consensus_count"] == 2
    assert abs(merged[0]["confidence"] - 0.84) < 1e-4

    gd = GroundingDinoEngine.__new__(GroundingDinoEngine)
    gd.device = "cpu"
    gd.dtype = torch.float32
    gd._prompt_token_cache = OrderedDict()
    tok_calls = {"n": 0}
    img_calls = {"n": 0}

    def _fake_tok(prompt, **_kw):
        tok_calls["n"] += 1
        return {"input_ids": torch.ones((1, 3), dtype=torch.long)}

    def _fake_img_proc(*_a, **_kw):
        img_calls["n"] += 1
        return {"pixel_values": torch.zeros((1, 3, 16, 16))}

    class _FakeModel:
        def __call__(self, **_kw):
            return {}

    gd.processor = SimpleNamespace(
        tokenizer=_fake_tok,
        image_processor=_fake_img_proc,
        post_process_grounded_object_detection=lambda *_a, **_kw: [{"boxes": [], "scores": [], "text_labels": []}],
    )
    gd.model = _FakeModel()

    pil = Image.new("RGB", (200, 150))
    gd.detect(pil, ["cup"], 0.3, 0.3)
    gd.detect(pil, ["cup"], 0.3, 0.3)
    assert img_calls["n"] == 2
    assert tok_calls["n"] == 1


def test_absent_target_suppression_filters_and_contrastive_anchors():
    from PIL import Image
    from app.services.targeting import match_target_label

    assert match_target_label("carpet", ["car"]) is None
    assert match_target_label("cupboard", ["cup"]) is None
    assert match_target_label("red coffee mug", ["mug"]) == "mug"

    # GroundingDinoEngine adds contrastive distractor anchors and filters distractor-only matches
    seen_prompts = []
    gd = GroundingDinoEngine.__new__(GroundingDinoEngine)
    gd.device = "cpu"
    gd.dtype = torch.float32
    gd._prompt_token_cache = OrderedDict()

    class _FakeModel:
        def __call__(self, **_kw):
            return {}

    class _FakeProc:
        def __call__(self, *, images, text, size=None, return_tensors="pt"):
            seen_prompts.append(text)
            return {"input_ids": torch.ones((1, 4), dtype=torch.long)}

        def post_process_grounded_object_detection(self, *_a, **_kw):
            return [{
                "boxes": [torch.tensor([10.0, 10.0, 120.0, 140.0])],
                "scores": [torch.tensor(0.75)],
                "text_labels": ["person"],
            }]

    gd.processor = _FakeProc()
    gd.model = _FakeModel()

    out = gd.detect(Image.new("RGB", (200, 150)), ["unicorn"], 0.3, 0.3)
    assert seen_prompts and "person" in seen_prompts[0] and "unicorn" in seen_prompts[0]
    assert out == []

    # VisionAgent drops whole-scene background boxes, zoom-unconfirmed weak hits, and sub-0.38 targets
    class _HallucinatingGrounding:
        def __init__(self):
            self.calls = 0

        def detect(self, *_a, **_kw):
            self.calls += 1
            if self.calls == 1:
                return [
                    {
                        "label": "unicorn",
                        "confidence": 0.45,
                        "bounding_box": {"x1": 0.0, "y1": 0.0, "x2": 198.0, "y2": 148.0},
                        "source": "grounding_dino",
                    },
                    {
                        "label": "unicorn",
                        "confidence": 0.32,
                        "bounding_box": {"x1": 40.0, "y1": 40.0, "x2": 80.0, "y2": 80.0},
                        "source": "grounding_dino",
                    },
                ]
            return []  # Zoom verify confirms crop is not a unicorn

    agent = VisionAgent()
    agent._initialized = True
    agent.grounding = _HallucinatingGrounding()
    res = agent.process_image(np.zeros((150, 200, 3), dtype=np.uint8), query="unicorn", zoom_verify=True)
    assert res["found"] is False
    assert res["detections"] == []


