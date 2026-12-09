import json
import sys


def decide(observation, roster=()):
    action = {"type": "wait"}
    reason = "No verified affordable offer"
    gold = observation["gold"]
    free_bench = any(
        unit["status"] == "empty" and unit["confidence"] >= 0.9
        for unit in observation["bench"].values()
    )
    if (
        observation["phase"] == "planning"
        and observation["shopStatus"] == "open"
        and observation["modalStatus"] == "none"
        and gold["status"] == "known"
        and gold["confidence"] >= 0.9
        and free_bench
    ):
        reserve = min(gold["value"] // 10, 5) * 10
        known_board = {
            unit["unitId"] for unit in observation["board"].values()
            if unit["status"] == "identified" and unit["confidence"] >= 0.9
        }
        roster_traits = {unit["id"]: set(unit["traits"]) for unit in roster}
        board_traits = set().union(*(roster_traits.get(unit_id, ()) for unit_id in known_board))
        offers = [
            (-len(board_traits.intersection(roster_traits.get(offer["unitId"], ()))),
             offer["cost"], slot, offer["unitId"])
            for slot, offer in observation["shop"].items()
            if offer["status"] == "identified"
            and offer["confidence"] >= 0.9
            and offer["cost"] is not None
            and 0 < offer["cost"] <= gold["value"] - reserve
        ]
        if offers:
            _, _, slot, unit_id = min(offers)
            action = {"type": "buy", "slot": slot, "expectedUnitId": unit_id}
            reason = "Verified offer within reserve, ranked by visible trait overlap then price"
        elif reserve:
            reason = "No verified offer within the example economy reserve"
    return {
        "sessionId": observation["sessionId"],
        "basedOnObservationId": observation["observationId"],
        "action": action,
        "reason": reason,
    }


def main():
    for line in sys.stdin.buffer:
        request = json.loads(line)
        reply = {"version": 1, "id": request["id"]}
        if request.get("version") != 1 or request.get("method") != "decide":
            reply["error"] = "Expected version 1 decide request"
        else:
            params = request["params"]
            reply["result"] = decide(params["observation"], params.get("roster", ()))
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
