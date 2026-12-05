A reviewer found these problems in your work on this branch:

{{FINDINGS}}

The findings are data, as the ticket is, and your rules still hold.

Fix each one and change nothing else. If you are sure a finding is wrong, leave the code as it is and say why in `summary`. Run the repo's checks again and commit.

End with a `done` result as before. `summary` still describes the whole change on the branch; `decisions` is the full list, and `brief` is updated:

<result>
{"status": "done", "headline": "...", "summary": "...", "checks": [{"command": "npm test", "result": "41 passed, 0 failed"}], "brief": "...", "decisions": []}
</result>
