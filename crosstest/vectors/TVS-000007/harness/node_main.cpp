// SPDX-License-Identifier: MIT
// TVS-000007 node driver (own code, not part of the node): calls shrincs::Verify of the SHRINCSNET
// node on hex inputs. Build it against the node built from source at the pin
// (shrincsnet/bitcoin-dev d8b78453361927175ce9c3c4465bd9294659f26a), for example:
//   clang++ -std=c++20 -O2 -I<node>/src -I<build>/src node_main.cpp <build>/lib/libbitcoin_crypto.a -o node_main
// Input lines: "<pubkey> <msg> <ctx> <sig>" in hex, "-" for an empty field. Output: "1" or "0" per line.
#include <crypto/shrincs.h>
#include <cstdio>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>
static std::vector<unsigned char> unhex(const std::string& s)
{
    std::vector<unsigned char> out;
    if (s == "-") return out;
    auto v = [](char c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; };
    for (size_t i = 0; i + 1 < s.size(); i += 2) out.push_back((v(s[i]) << 4) | v(s[i + 1]));
    return out;
}
int main()
{
    std::string line, pk, msg, ctx, sig;
    while (std::getline(std::cin, line)) {
        std::istringstream in{line};
        if (!(in >> pk >> msg >> ctx >> sig)) continue;
        const auto p{unhex(pk)}, m{unhex(msg)}, c{unhex(ctx)}, s{unhex(sig)};
        std::puts(shrincs::Verify(m, s, c, p) ? "1" : "0");
    }
}
