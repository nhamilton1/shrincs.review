// Throwaway harness (TASK-003291). Links the pinned node's own libbitcoin_common
// (pow.cpp, chain.cpp, kernel/chainparams.cpp) and compares the nBits that
// GetNextWorkRequired demands on a custom signet with nPowTargetSpacing 600
// (what stock Bitcoin Core v32.1 always uses) and 150 (-signetblocktime=150),
// on a header chain whose timestamps follow the live SHRINCSNET chain.
#include <chain.h>
#include <kernel/chainparams.h>
#include <pow.h>
#include <util/strencodings.h>

#include <cstdio>
#include <cstdlib>
#include <memory>
#include <vector>

int main(int argc, char** argv)
{
    const int N = 8070;
    const int64_t spacing_sim = argc > 1 ? std::atoll(argv[1]) : 150;
    // Real SHRINCSNET header timestamps (explorer, read-only GETs).
    const int64_t t0 = 1598918400, t1 = 1796835180, t2015 = 1797057256, t2016 = 1797057406;

    auto mk = [](std::optional<int64_t> spacing) {
        CChainParams::SigNetOptions o;
        o.challenge = ParseHex("512103e315631984f5d5cbe7e95fe0cf05e9807e90a951c63fa4c01935e59286fb612551ae");
        o.pow_target_spacing = spacing;
        return CChainParams::SigNet(o);
    };
    const auto stock = mk(std::nullopt); // same as v32.1: spacing 600
    const auto fast = mk(150);
    const auto& cs = stock->GetConsensus();
    const auto& cf = fast->GetConsensus();
    std::printf("interval stock=%lld fast=%lld\n", (long long)cs.DifficultyAdjustmentInterval(), (long long)cf.DifficultyAdjustmentInterval());

    // Chain as the upgraded (spacing 150) node builds it: each block carries the nBits fast params demand.
    std::vector<std::unique_ptr<CBlockIndex>> idx;
    for (int h = 0; h < N; ++h) {
        auto bi = std::make_unique<CBlockIndex>();
        bi->nHeight = h;
        bi->pprev = h ? idx.back().get() : nullptr;
        int64_t t;
        if (h == 0) t = t0;
        else if (h <= 2015) t = t1 + (t2015 - t1) * (h - 1) / 2014;
        else t = t2016 + (h - 2016) * spacing_sim;
        bi->nTime = (uint32_t)t;
        if (h == 0) bi->nBits = 0x1e0377ae;
        else {
            CBlockHeader hdr; hdr.nTime = bi->nTime;
            bi->nBits = GetNextWorkRequired(bi->pprev, &hdr, cf);
        }
        bi->BuildSkip();
        idx.push_back(std::move(bi));
    }
    int first_diff = -1;
    for (int h = 1; h < N; ++h) {
        CBlockHeader hdr; hdr.nTime = idx[h]->nTime;
        const unsigned want_stock = GetNextWorkRequired(idx[h - 1].get(), &hdr, cs);
        const bool permitted = PermittedDifficultyTransition(cs, h, idx[h - 1]->nBits, idx[h]->nBits);
        if (h == 2016 || h == 4032 || h == 8064 || (want_stock != idx[h]->nBits && first_diff < 0)) {
            std::printf("h=%d chain_nBits=0x%08x stock_requires=0x%08x %s stock_PermittedDifficultyTransition=%d\n", h, idx[h]->nBits, want_stock,
                        want_stock == idx[h]->nBits ? "MATCH" : "MISMATCH(bad-diffbits)", (int)permitted);
        }
        if (want_stock != idx[h]->nBits && first_diff < 0) {
            first_diff = h;
            break; // a stock node stops at its first rejected header; later heights would compare against the fast chain only
        }
    }
    std::printf("first height where stock v32.1 params reject the fast chain's nBits: %d (sim spacing after 2016: %lld s)\n", first_diff, (long long)spacing_sim);
    return 0;
}
