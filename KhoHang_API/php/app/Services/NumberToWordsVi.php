<?php

namespace App\Services;

/** Port of number_to_words_vi.py */
class NumberToWordsVi
{
    private const ONES = ['', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];

    private const TEENS = ['mười', 'mười một', 'mười hai', 'mười ba', 'mười bốn', 'mười lăm',
        'mười sáu', 'mười bảy', 'mười tám', 'mười chín'];

    private const TENS = ['', 'mười', 'hai mươi', 'ba mươi', 'bốn mươi', 'năm mươi',
        'sáu mươi', 'bảy mươi', 'tám mươi', 'chín mươi'];

    private const SCALES = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ'];

    private const MAX_SUPPORTED = 1000000000000000000;

    private static function group(int $num, bool $isLeading = true): string
    {
        if ($num === 0) {
            return '';
        }
        $hundred = intdiv($num, 100);
        $rem = $num % 100;
        $ten = intdiv($rem, 10);
        $one = $rem % 10;
        $r = '';
        if ($hundred > 0) {
            $r .= self::ONES[$hundred].' trăm';
            if ($rem > 0) {
                $r .= ' ';
            }
        } elseif (! $isLeading && $rem > 0) {
            $r .= 'không trăm ';
        }
        if ($rem >= 10 && $rem < 20) {
            $r .= $rem === 15 ? 'mười lăm' : self::TEENS[$rem - 10];
        } elseif ($rem >= 20) {
            $r .= self::TENS[$ten];
            if ($one > 0) {
                $r .= ' ';
                if ($one === 1 && $ten > 1) {
                    $r .= 'mốt';
                } elseif ($one === 5 && $ten > 0) {
                    $r .= 'lăm';
                } else {
                    $r .= self::ONES[$one];
                }
            }
        } elseif ($rem > 0) {
            $r .= ($hundred > 0 || ! $isLeading) ? 'lẻ '.self::ONES[$one] : self::ONES[$one];
        }

        return $r;
    }

    public static function number(int $num): string
    {
        if ($num === PHP_INT_MIN || $num <= -self::MAX_SUPPORTED || $num >= self::MAX_SUPPORTED) {
            throw new \InvalidArgumentException('Number exceeds supported range');
        }
        if ($num === 0) {
            return 'không';
        }
        if ($num < 0) {
            return 'âm '.self::number(-$num);
        }
        $groups = [];
        while ($num > 0) {
            $groups[] = $num % 1000;
            $num = intdiv($num, 1000);
        }
        $parts = [];
        $topIndex = count($groups) - 1;
        for ($i = $topIndex; $i >= 0; $i--) {
            if ($groups[$i] > 0) {
                $scale = self::SCALES[$i] ?? '';
                $isLeading = ($i === $topIndex);
                $parts[] = self::group($groups[$i], $isLeading).($scale !== '' ? ' '.$scale : '');
            }
        }

        return preg_replace('/\s+/u', ' ', trim(implode(' ', $parts)));
    }

    public static function amount(float $amount, string $currency = 'đồng', bool $capitalize = true): string
    {
        if (! is_finite($amount)) {
            throw new \InvalidArgumentException('Amount must be finite');
        }
        $rounded = round($amount);
        if (abs($rounded) >= (float) self::MAX_SUPPORTED) {
            throw new \InvalidArgumentException('Amount exceeds supported range');
        }
        $intAmount = (int) $rounded;
        $r = self::number($intAmount);
        if ($r === 'không') {
            $r = 'Không '.$currency;
        } else {
            $r .= ' '.$currency;
            if ($intAmount >= 1000 && ($intAmount % 1000) === 0) {
                $r .= ' chẵn';
            }
        }
        if ($capitalize && $r !== '') {
            $r = mb_strtoupper(mb_substr($r, 0, 1)).mb_substr($r, 1);
        }

        return $r;
    }
}
