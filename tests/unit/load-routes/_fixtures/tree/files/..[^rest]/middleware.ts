import { NextFunction, Request, Response } from 'express';

export default [
    (req: Request, res: Response, next: NextFunction) => {
        if (req.headers['x-block'] === 'files') {
            res.status(403).json({ guard: 'files' });
            return;
        }
        next();
    },
    (_err: Error, _req: Request, res: Response, _next: NextFunction) => {
        res.status(500).json({ handledBy: 'files' });
    },
];
