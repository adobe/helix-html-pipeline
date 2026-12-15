# Prevent Scripting

[a](javascript:alert(1)) [b](JavaScript:alert(1)) <a href="&#x6A;ava&#x09;script:alert(2)">c</a> <a href=" javascript:alert(3)">d</a>

<script type="application/ld+json">{"a":"\u003c/script\u003e\u003cscript\u003ealert(4)\u003c/script\u003e"}</script>

<script type="application/ld+json">{"x":"</script><script>alert(5)</script>"}</script>

<script>alert(6)</script>
