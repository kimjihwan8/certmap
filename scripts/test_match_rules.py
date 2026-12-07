# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest"]
# ///
"""매칭 규칙 단위 테스트: 결정 일지에 적은 사례가 지금 코드에서도 그대로 판정되는지. 결정 일지 55번.

사용: uv run --with pytest pytest scripts/test_match_rules.py -v

규칙을 고칠 때마다 돌린다. 사례는 모두 실제로 정답지·매칭 결과에서 나온 것이고,
그 사례 때문에 생긴 규칙 옆에 결정 일지 번호를 적었다 (테스트가 깨지면 어느 결정이 흔들렸는지 바로 보인다).
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_core import common_bigrams, dice, judge_v0, judge_v1, level, level_v1, branch_conflict  # noqa: E402
from normalize import _selftest, name_core, name_norm, split_branch  # noqa: E402


def cert(name, branch=None):
    """인증 한 건 (prep_certs.py 와 같은 방식으로 비교용 이름을 만든다)"""
    return {"name_raw": name, "name_norm": name_norm(name), "name_core": name_core(name),
            "branch": split_branch(name)[1] if branch is None else branch}


def store(name, branch="", cat="음식"):
    """상가 가게 한 곳 (prep_sangga.py 와 같은 방식. 상가는 상호명과 지점명을 칸을 나눠 적는다)"""
    return {"store_id": f"S-{name}-{branch}-{cat}", "name_raw": name, "branch_raw": branch,
            "name_norm": name_norm(name), "name_core": name_core(name),
            "name_full_norm": name_norm(name + branch), "cat_large": cat}


# ── 정리 (normalize.py) ─────────────────────────────────────────────

def test_normalize_selftest():
    """normalize.py 에 원래 있던 사례 표 (주소·지점명 나누기)"""
    _selftest()


@pytest.mark.parametrize("raw, want", [
    ("(주)고려회관", "고려회관"),          # 법인 표기 삭제
    ("청풍 황금떡갈비", "청풍황금떡갈비"),   # 띄어쓰기 삭제
    ("Bruxie(브럭시)", "bruxie브럭시"),    # 괄호·대소문자
])
def test_name_norm(raw, want):
    assert name_norm(raw) == want


@pytest.mark.parametrize("raw, want", [
    ("곽만근갈비탕(평내점)", ("곽만근갈비탕", "평내점")),   # 괄호 안 '…점'
    ("반하정 수지본점", ("반하정", "수지본점")),           # 띄어 쓴 '…점'
    ("중화반점", ("중화반점", "")),                       # '반점'은 지점이 아니다
    ("화심순두부본점", ("화심순두부본점", "")),             # 붙여 쓴 '본점'은 이름일 수 있다
])
def test_split_branch(raw, want):
    assert split_branch(raw) == want


# ── 이름 수준 (같음 / 포함 / 비슷함, 결정 13번) ─────────────────────

@pytest.mark.parametrize("c, s, want", [
    (cert("(주)고려회관"), store("고려회관"), "exact"),                         # 정리한 이름이 같다
    (cert("곽만근갈비탕(평내점)"), store("곽만근갈비탕", "평내점"), "full"),       # 인증 = 상호명 + 지점명
    (cert("투썸플레이스 덕례점"), store("투썸플레이스"), "core"),                  # 지점명을 뗀 본이름이 같다
    (cert("고려회관 본점"), store("고려회관"), "contain"),                       # '본점' 하나는 지점으로 안 봐서 포함
    (cert("청진옥"), store("청진"), "contain"),                                 # 한쪽이 다른 쪽을 통째로 포함
    (cert("미도리회집"), store("미도리횟집"), "similar"),                        # 두 글자 묶음 유사도 0.5
    (cert("청진옥"), store("스타벅스"), "none"),
])
def test_level(c, s, want):
    assert level(c, s) == want


def test_dice_example():
    """'미도리회집' {미도,도리,리회,회집} vs '미도리횟집' {미도,도리,리횟,횟집} → 2×2 / (4+4) = 0.5"""
    assert dice("미도리회집", "미도리횟집") == 0.5


def test_contain_needs_two_letters():
    """한 글자는 포함으로 보지 않는다 ('회'가 아무 이름에나 들어가서)"""
    assert level(cert("회"), store("회사앞식당")) != "contain"


# ── v1 에서 고친 오답들 (결정 17번) ───────────────────────────────

def test_branch_name_no_longer_makes_similar():
    """v0 오답: 지점명 '여주대점'이 겹쳐서 다른 브랜드가 '비슷함'이 됐다. v1 은 지점명을 떼고 잰다"""
    c, s = cert("굽네치킨(여주대점)"), store("호식이두마리치킨여주대점")
    assert level(c, s) == "similar"                    # v0 기준: 틀린 판정
    assert level_v1(c, s, common_bigrams([s])) == "none"


@pytest.mark.parametrize("c, s", [
    (cert("롯데리아 언더랜드점"), store("롯데리아키자니아")),                         # 나머지 '키자니아' ≠ '언더랜드점'
    (cert("한옥집김치찜 인천공항제1터미널점"), store("한옥집김치찜인천공항제2", "터미널점")),  # 숫자 1 ≠ 2
])
def test_branch_conflict(c, s):
    assert branch_conflict(c, s)
    assert level_v1(c, s, common_bigrams([s])) == "none"


def test_same_branch_written_differently_is_not_conflict():
    """'공차(롯데아울렛 파주점)' vs '공차파주점 [롯데아울렛]': 지점 표기만 다르다"""
    assert not branch_conflict(cert("공차(롯데아울렛 파주점)"), store("공차파주점", "롯데아울렛"))


def test_place_name_only_is_not_contain():
    """휴게소 건물: 후보 이름이 가게가 아니라 위치('시흥하늘휴게소')뿐이면 포함으로 보지 않는다"""
    cands = [store("시흥하늘휴게소", cat="소매"), store("시흥하늘휴게소호두과자"), store("시흥하늘휴게소편의점", cat="소매")]
    common = common_bigrams(cands)
    assert level(cert("시흥하늘휴게소교동도나스"), cands[0]) == "contain"    # v0 기준
    assert level_v1(cert("시흥하늘휴게소교동도나스"), cands[0], common) == "none"


def test_common_bigrams_are_place_words():
    """같은 건물 후보 3곳 이상에 나오는 글자 묶음 = 위치. 역사 건물의 '선유도역점'"""
    cands = [store("얌샘선유도역점"), store("돼지대첩영등포선유도역점"), store("담소소사골순대선유도역점")]
    assert {"선유", "유도", "도역", "역점"} <= common_bigrams(cands)


# ── 판정 (확정 / 보류, 결정 13·17번) ──────────────────────────────

def test_one_same_name_is_confirmed():
    pick, why = judge_v1(cert("돈금정"), [store("돈금정"), store("만호")])
    assert pick["name_raw"] == "돈금정" and why == "same"


def test_similar_name_but_not_food_is_held():
    """비슷한 이름이어도 음식점이 아니면 붙이지 않는다: 호텔 안 스시집 → 호텔 (결정 13번)"""
    pick, why = judge_v1(cert("(주)조선호텔앤리조트 스시조"), [store("조선호텔앤리조트", cat="숙박")])
    assert pick is None and why == "near_hold"


def test_duplicate_listing_picks_first():
    """상가에 같은 가게가 두 번 실렸으면 첫 번째를 고른다. v0 는 보류했다"""
    cands = [store("할매국밥", cat="음식"), store("할매국밥", cat="음식")]
    cands[1]["store_id"] += "-2"
    assert judge_v0(cert("할매국밥"), cands)[0] is None
    assert judge_v1(cert("할매국밥"), cands)[1] == "same_dup"


def test_no_candidates_in_building():
    assert judge_v1(cert("어디없는집"), []) == (None, "no_bldg")
